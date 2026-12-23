const Database = require('../../Database')
const { validateFormValues, PANEL_EXTENSION_TARGETS, LANGUAGE_CODE_REGEX } = require('../../utils/pluginManifest')
const { toPlainUser } = require('../../utils/pluginApi')
const { PluginProcessError, PluginHookError } = require('../../utils/pluginProcess')
const { getExtensionEntity } = require('../../utils/pluginEntities')
const { normalizePanel, normalizePage, findPageAction } = require('../../utils/pluginResults')
const { createFrameToken, verifyFrameToken, resolveUiFile, resolveSdkFile, FRAME_SDK_PREFIX } = require('../../utils/pluginFrames')
const TokenManager = require('../../auth/TokenManager')
const { isPlainObject, TimeoutError, PluginStoppedError, formatDuration, withTimeout } = require('./shared')

/**
 * @typedef {import('../PluginManager').PluginExtension} PluginExtension
 * @typedef {import('../PluginManager').PluginActionContextProps} PluginActionContextProps
 * @typedef {import('../PluginManager').PluginEntry} PluginEntry
 * @typedef {import('../PluginManager').PluginHookResult} PluginHookResult
 */

/** Calling plugin hooks: actions, panels and pages. The methods are added to PluginManager. */
class PluginManagerHooks {
  /**
   * @param {PluginEntry} plugin
   * @param {string} name
   * @returns {PluginExtension|null}
   */
  getExtension(plugin, name) {
    return plugin.manifest.extensions.find((ext) => ext.name === name) || null
  }

  /**
   * @param {PluginExtension} extension
   * @returns {boolean} the extension shows a panel instead of running an action
   */
  isPanelExtension(extension) {
    return PANEL_EXTENSION_TARGETS.includes(extension.target)
  }

  /**
   * @param {import('../../models/User')} user
   * @param {PluginExtension} extension
   * @returns {boolean}
   */
  checkUserCanUseExtension(user, extension) {
    if (!extension.restrictToAccountTypes) return true
    return extension.restrictToAccountTypes.includes(user.type)
  }

  /**
   * Start a hook in the plugin's process or in the server
   *
   * @param {PluginEntry} plugin
   * @param {string} hookName
   * @param {Object} contextProps hook specific properties of the context. Plain JSON for plugins with "apiVersion": 1.
   * @param {any[]} args arguments after the context
   * @param {AbortSignal} [signal] becomes context.signal
   * @returns {Promise<*>} what the hook returns
   */
  invokeHook(plugin, hookName, contextProps, args, signal) {
    if (plugin.process) {
      return plugin.process.callHook(hookName, contextProps, args, signal)
    }
    const pluginModule = plugin.module
    const props = signal ? { ...contextProps, signal } : contextProps
    return Promise.resolve().then(() => pluginModule[hookName](this.getContext(plugin, props), ...args))
  }

  /**
   * Call a plugin hook with a timeout, isolating errors thrown by the plugin.
   * The hook's context has `signal`, an AbortSignal that aborts when the hook times out or the plugin stops.
   *
   * @param {PluginEntry} plugin
   * @param {string} hookName
   * @param {Object} contextProps hook specific properties of the context. Plain JSON for plugins with "apiVersion": 1.
   * @param {any[]} args arguments after the context
   * @param {Object} [options]
   * @param {number} [options.timeoutMs]
   * @param {((settled: Promise<void>) => void)|null} [options.onTimeout] Called when the hook times out, with when it is really done
   * @returns {Promise<{ ok: true, value: * } | { ok: false, timedOut: boolean }>}
   */
  async runHook(plugin, hookName, contextProps, args, { timeoutMs = this.hookTimeoutMs, onTimeout = null } = {}) {
    if ((!plugin.module && !plugin.process) || !plugin.hooks.has(hookName)) {
      this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" cannot run ${hookName}: the plugin is not running or has no ${hookName} hook`)
      return { ok: false, timedOut: false }
    }
    const controller = new AbortController()
    plugin.hookControllers.add(controller)
    // Stop waiting for the hook when the plugin stops
    const stopped = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new PluginStoppedError(`stopped while ${hookName} was running`)), { once: true }))
    let hookPromise = null
    try {
      hookPromise = this.invokeHook(plugin, hookName, contextProps, args, controller.signal)
      const value = await withTimeout(Promise.race([hookPromise, stopped]), timeoutMs, `${hookName} timed out after ${formatDuration(timeoutMs)}`)
      return { ok: true, value }
    } catch (error) {
      if (error instanceof TimeoutError) {
        controller.abort(error)
        this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" ${error.message}`)
        // The hook goes on until it is done, or until its process stops
        const settled = hookPromise.then(
          () => {},
          () => {}
        )
        onTimeout?.(settled)
        return { ok: false, timedOut: true }
      }
      if (error instanceof PluginStoppedError) {
        this.logPlugin(plugin, 'warn', `Plugin "${plugin.manifest.name}" ${error.message}`)
        return { ok: false, timedOut: false }
      }
      if (error instanceof PluginProcessError) {
        this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" ${hookName} failed: ${error.message}`)
        return { ok: false, timedOut: false }
      }
      this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" ${hookName} threw an error`, error instanceof PluginHookError ? error.remoteStack || error.message : error)
      return { ok: false, timedOut: false }
    } finally {
      plugin.hookControllers.delete(controller)
    }
  }

  /**
   * Call a plugin hook that returns { message } or { error }
   *
   * @param {PluginEntry} plugin
   * @param {'onAction'|'onConfigSave'|'onJob'|'onUserConfigSave'} hookName
   * @param {Object} contextProps
   * @param {any[]} args
   * @param {Object} [options]
   * @param {number} [options.timeoutMs]
   * @param {(settled: Promise<void>) => void} [options.onTimeout] see runHook
   * @returns {Promise<PluginHookResult>}
   */
  async callHook(plugin, hookName, contextProps, args, options) {
    const result = await this.runHook(plugin, hookName, contextProps, args, options)
    if (!result.ok) {
      return { success: false, message: null, threw: true, timedOut: result.timedOut }
    }
    const { value } = result
    if (isPlainObject(value) && value.error) {
      return { success: false, message: String(value.error) }
    }
    return {
      success: true,
      message: isPlainObject(value) && typeof value.message === 'string' ? value.message : null
    }
  }

  /**
   * Find what an extension is used on (library item, podcast episode, library, series or author)
   * and check that the user can access it.
   *
   * @param {import('../../models/User')} user
   * @param {PluginExtension} extension
   * @param {*} entityId
   * @returns {Promise<import('../../utils/pluginEntities').PluginExtensionEntity>}
   * @throws {PluginError}
   */
  getExtensionEntity(user, extension, entityId) {
    return getExtensionEntity(user, extension.target, entityId)
  }

  /**
   * Context properties for a hook run for a user, for plugins with "apiVersion": 1:
   * the user, their settings for the plugin and the plugin's storage for them
   *
   * @param {PluginEntry} plugin
   * @param {import('../../models/User')|import('../../utils/pluginApi').PluginPlainUser} user
   * @returns {Promise<Object>}
   */
  async getUserContext(plugin, user) {
    const userData = await this.getUserData(plugin, user.id)
    return {
      // What the user can do on the server, so plugins can refuse the same
      user: { ...toPlainUser(user), permissions: { update: !!user.canUpdate, delete: !!user.canDelete, download: !!user.canDownload, upload: !!user.canUpload } },
      userConfig: this.getUserConfig(plugin, userData),
      // Becomes context.userStorage, the storage API (see getContext)
      userStorage: { userId: user.id, storage: isPlainObject(userData?.storage) ? structuredClone(userData.storage) : {} }
    }
  }

  /**
   * Run a plugin extension action. Caller is responsible for checking the user can use the extension
   * and can access what it is used on.
   *
   * @param {PluginEntry} plugin
   * @param {PluginExtension} extension
   * @param {PluginActionContextProps} actionContext the user, and the models of what the action is used on
   * @param {*} formData Values from the extension prompt
   * @param {Object} [entityJson] what the action is used on as plain JSON (see getExtensionEntity), for plugins with "apiVersion": 1
   * @returns {Promise<PluginHookResult & { errors?: string[] }>}
   */
  async runAction(plugin, extension, actionContext, formData, entityJson = null) {
    const formFields = extension.prompt?.formFields || []
    const { values, errors, hiddenFields } = validateFormValues(formFields, formData)
    if (!errors.length) errors.push(...(await this.checkFormEntityValues(formFields, values, hiddenFields, actionContext.user)))
    if (errors.length) {
      return { success: false, message: null, errors }
    }

    this.logPlugin(plugin, 'info', `User "${actionContext.user.username}" running action "${extension.name}" of plugin "${plugin.manifest.name}"`)
    let hookContext = actionContext
    if (plugin.manifest.apiVersion >= 1) {
      // The stable API passes plain JSON, not database models
      hookContext = {
        ...(await this.getUserContext(plugin, actionContext.user)),
        libraryItem: null,
        ...(entityJson || { libraryItem: actionContext.libraryItem ? actionContext.libraryItem.toOldJSONExpanded() : null })
      }
    }
    return this.callHook(plugin, 'onAction', hookContext, [extension.name, extension.target, values])
  }

  /**
   * Content of an item page panel from the plugin's onPanel hook
   *
   * @param {PluginEntry} plugin
   * @param {PluginExtension} extension a panel extension
   * @param {import('../../models/User')} user
   * @param {Object} entityJson what the panel is shown for as plain JSON (see getExtensionEntity)
   * @returns {Promise<{ panel: import('../../utils/pluginResults').PluginPanel|null } | { error: string, status: number }>}
   */
  async getPanel(plugin, extension, user, entityJson) {
    const contextProps = { ...(await this.getUserContext(plugin, user)), ...entityJson }
    const result = await this.runHook(plugin, 'onPanel', contextProps, [extension.name, extension.target])
    if (!result.ok) {
      return result.timedOut ? { status: 504, error: 'The plugin took too long to respond' } : { status: 500, error: 'Plugin panel failed' }
    }
    const { panel, error } = normalizePanel(result.value)
    if (error) {
      this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" returned an invalid panel for "${extension.name}": ${error}`)
      return { status: 500, error: 'Plugin returned an invalid panel' }
    }
    return { panel }
  }

  /**
   * @param {import('../../models/User')} user
   * @param {import('../../utils/pluginManifest').PluginPage} page
   * @returns {boolean}
   */
  checkUserCanUsePage(user, page) {
    if (page.access === 'root') return user.isRoot
    if (page.access === 'admin') return user.isAdminOrUp
    return page.access === 'user'
  }

  /**
   * Content of a plugin page from the plugin's onPage hook, for a user
   *
   * @param {PluginEntry} plugin
   * @param {import('../../utils/pluginManifest').PluginPage} page
   * @param {import('../../models/User')} user
   * @param {Object} [options]
   * @param {*} [options.language] language code of the web app, passed on to the plugin when valid
   * @returns {Promise<{ content: import('../../utils/pluginResults').PluginPageContent } | { error: string, status: number }>}
   */
  async getPageContent(plugin, page, user, { language = null } = {}) {
    if (page.html) {
      // An HTML page: the client shows the plugin's file in a sandboxed frame. onPage is not called.
      const token = createFrameToken({ secret: TokenManager.TokenSecret, pluginId: plugin.manifest.id, pageName: page.name, userId: user.id })
      const url = `/plugin-frames/${plugin.manifest.id}/${token}/${page.html}`
      return { content: { title: null, blocks: [{ type: 'frame', url }] } }
    }
    const request = { language: typeof language === 'string' && LANGUAGE_CODE_REGEX.test(language.toLowerCase()) ? language.toLowerCase() : null }
    const result = await this.runHook(plugin, 'onPage', await this.getUserContext(plugin, user), [page.name, request])
    if (!result.ok) {
      return result.timedOut ? { status: 504, error: 'The plugin took too long to respond' } : { status: 500, error: 'Plugin page failed' }
    }
    const { page: content, error } = normalizePage(result.value)
    if (error) {
      this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" returned an invalid page for "${page.name}": ${error}`)
      return { status: 500, error: 'Plugin returned an invalid page' }
    }
    return { content }
  }

  /**
   * Run an action on a plugin page: submit a form, click a button or a row action.
   * The page is rendered again for the user to check that the action is on it, and form values
   * are checked against the form's fields, so users can only run the actions the plugin shows them.
   *
   * @param {PluginEntry} plugin
   * @param {import('../../utils/pluginManifest').PluginPage} page
   * @param {import('../../models/User')} user
   * @param {{ action: *, rowId?: *, values?: *, language?: * }} input
   * @returns {Promise<(PluginHookResult & { errors?: string[] }) | { error: string, status: number }>}
   */
  async runPageAction(plugin, page, user, { action, rowId = null, values = null, language = null }) {
    if (typeof action !== 'string') return { status: 400, error: 'action is required' }
    const rendered = await this.getPageContent(plugin, page, user, { language })
    if (rendered.error) return rendered
    const found = findPageAction(rendered.content, action, typeof rowId === 'string' ? rowId : null)
    if (!found) return { status: 404, error: 'This action is not on the page. Load the page again.' }
    if (!plugin.hooks.has('onPageAction')) {
      this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" page "${page.name}" has actions but the plugin has no onPageAction hook`)
      return { status: 500, error: 'Plugin page action failed' }
    }

    let data = {}
    if (found.type === 'form') {
      const { formFields } = found.form
      const validated = validateFormValues(formFields, values)
      if (!validated.errors.length) validated.errors.push(...(await this.checkFormEntityValues(formFields, validated.values, validated.hiddenFields, user)))
      if (validated.errors.length) return { success: false, message: null, errors: validated.errors }
      data = validated.values
    } else if (found.type === 'button') {
      data = found.button.data ? structuredClone(found.button.data) : {}
    } else {
      data = { rowId: found.rowId }
    }
    this.logPlugin(plugin, 'info', `User "${user.username}" running action "${action}" on page "${page.name}" of plugin "${plugin.manifest.name}"`)
    return this.callHook(plugin, 'onPageAction', await this.getUserContext(plugin, user), [page.name, action, data])
  }

  /**
   * A file of a plugin's HTML page, for GET /plugin-frames/:pluginId/:token/*.
   * The token names the user and the page. The user must still be active and able to open the page,
   * and the plugin must be running.
   *
   * @param {string} pluginId
   * @param {string} token
   * @param {string} filePath relative to the plugin's "ui" folder, or a file the server adds to frames, like "_abs/frame.js"
   * @returns {Promise<{ path: string, contentType: string }|null>} null when not found or not allowed
   */
  async getFrameFile(pluginId, token, filePath) {
    const plugin = this.getLoadedPlugin(pluginId)
    if (!plugin) return null
    const verified = verifyFrameToken({ secret: TokenManager.TokenSecret, pluginId: plugin.manifest.id, token })
    if (!verified) return null
    const page = plugin.manifest.pages.find((p) => p.name === verified.pageName)
    if (!page?.html) return null
    const user = await Database.userModel.getUserById(verified.userId)
    if (!user?.isActive || !this.checkUserCanUsePage(user, page)) return null
    if (typeof filePath !== 'string') return null
    if (filePath.startsWith(FRAME_SDK_PREFIX)) return resolveSdkFile(global.appRoot, filePath)
    return resolveUiFile(plugin.path, filePath)
  }
}

module.exports = PluginManagerHooks
