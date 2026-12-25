const Logger = require('../../Logger')
const { validateFormValues, PANEL_EXTENSION_TARGETS } = require('../../utils/pluginManifest')
const { toPlainUser } = require('../../utils/pluginApi')
const { getExtensionEntity } = require('../../utils/pluginEntities')
const { normalizePanel } = require('../../utils/pluginResults')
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
   * Call a plugin hook with a timeout, isolating errors thrown by the plugin.
   * The hook's context has `signal`, an AbortSignal that aborts when the hook times out or the plugin stops.
   *
   * @param {PluginEntry} plugin
   * @param {string} hookName
   * @param {Object} contextProps hook specific properties of the context
   * @param {any[]} args arguments after the context
   * @param {Object} [options]
   * @param {number} [options.timeoutMs]
   * @param {((settled: Promise<void>) => void)|null} [options.onTimeout] Called when the hook times out, with when it is really done
   * @returns {Promise<{ ok: true, value: * } | { ok: false, timedOut: boolean }>}
   */
  async runHook(plugin, hookName, contextProps, args, { timeoutMs = this.hookTimeoutMs, onTimeout = null } = {}) {
    if (!plugin.module || typeof plugin.module[hookName] !== 'function') {
      Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" cannot run ${hookName}: the plugin is not running or has no ${hookName} hook`)
      return { ok: false, timedOut: false }
    }
    const pluginModule = plugin.module
    const controller = new AbortController()
    plugin.hookControllers.add(controller)
    // Stop waiting for the hook when the plugin stops
    const stopped = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new PluginStoppedError(`stopped while ${hookName} was running`)), { once: true }))
    let hookPromise = null
    try {
      hookPromise = Promise.resolve().then(() => pluginModule[hookName](this.getContext(plugin, { ...contextProps, signal: controller.signal }), ...args))
      const value = await withTimeout(Promise.race([hookPromise, stopped]), timeoutMs, `${hookName} timed out after ${formatDuration(timeoutMs)}`)
      return { ok: true, value }
    } catch (error) {
      if (error instanceof TimeoutError) {
        controller.abort(error)
        Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" ${error.message}`)
        // The hook goes on until it is done, or until its process stops
        const settled = hookPromise.then(
          () => {},
          () => {}
        )
        onTimeout?.(settled)
        return { ok: false, timedOut: true }
      }
      if (error instanceof PluginStoppedError) {
        Logger.warn(`[PluginManager] Plugin "${plugin.manifest.name}" ${error.message}`)
        return { ok: false, timedOut: false }
      }
      Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" ${hookName} threw an error`, error)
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
      // Becomes context.userStorage, the storage API
      userStorage: { userId: user.id, storage: userData?.storage }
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

    Logger.info(`[PluginManager] User "${actionContext.user.username}" running action "${extension.name}" of plugin "${plugin.manifest.name}"`)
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
      Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" returned an invalid panel for "${extension.name}": ${error}`)
      return { status: 500, error: 'Plugin returned an invalid panel' }
    }
    return { panel }
  }
}

module.exports = PluginManagerHooks
