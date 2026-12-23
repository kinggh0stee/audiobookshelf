/**
 * Plugin support for Audiobookshelf apps: a reference client that apps, such as the mobile apps, can copy.
 *
 * It has no dependencies and no UI. The app passes its own request function, which adds the user's token,
 * and says which plugin features it can show. The client loads the plugins the user can use, keeps only what
 * the app can show, translates labels with the plugins' strings, and calls the plugin routes.
 *
 * See docs/plugins/apps.md.
 *
 * @example
 * const client = createPluginAppClient({
 *   request: (method, path, body) => this.$nativeHttp.request(method, path, body),
 *   supported: { extensionTargets: ['item.detail.actions', 'item.detail.panel'], pageBlockTypes: ['heading', 'text'], formFieldTypes: ['text', 'checkbox'] }
 * })
 * await client.load('de')
 * const actions = client.getExtensions('item.detail.actions')
 */

/** The version of the format of extensions, panels and pages this client knows */
const KNOWN_FORMAT_VERSION = 1

/**
 * @typedef SupportedFeatures What the app can show
 * @property {string[]} extensionTargets e.g. ['item.detail.actions', 'item.detail.panel']
 * @property {string[]} [pageBlockTypes] blocks of plugin pages, e.g. ['heading', 'text', 'stats']
 * @property {string[]} [formFieldTypes] fields of prompts and page forms, e.g. ['text', 'checkbox']
 *
 * @typedef AppExtension An extension the app can show
 * @property {string} pluginId
 * @property {string} pluginName
 * @property {string} name the extension's name, passed back to the server
 * @property {string} target
 * @property {string} label translated
 * @property {{ message: string, formFields: Object[] }|null} prompt with a translated message, null without a prompt
 * @property {boolean} canRunInApp false if the prompt has form fields the app cannot show: open the web client instead
 *
 * @typedef AppPage A plugin page the user can open
 * @property {string} pluginId
 * @property {string} pluginName
 * @property {string} name
 * @property {string} label translated
 * @property {string|null} icon a Material Symbols name
 * @property {'blocks'|'html'} type "html" pages are the plugin's own HTML in a sandboxed frame: most apps open them in the web client
 */

const TEXT_FIELD_TYPES = ['text', 'textarea', 'password']

/**
 * @param {Object} field a form field of a prompt or a page form
 * @returns {*} the value of the field when it is not filled in
 */
function getEmptyValue(field) {
  if (field.type === 'checkbox') return false
  if (field.type === 'tags' || field.multiple) return []
  if (TEXT_FIELD_TYPES.includes(field.type)) return ''
  return null
}

/**
 * The values a form starts with: each field's default, or its empty value
 *
 * @param {Object[]} formFields
 * @returns {Object} values keyed by field name
 */
function getFormDefaults(formFields) {
  const values = {}
  for (const field of formFields || []) {
    if (field.type === 'section') continue
    const hasDefault = field.default !== undefined && field.default !== null
    values[field.name] = hasDefault ? JSON.parse(JSON.stringify(field.default)) : getEmptyValue(field)
  }
  return values
}

/**
 * The fields and sections to show for the current values, as the web client shows them.
 * A field with "showIf" is shown when the field it depends on is shown and has one of the values in "equals".
 * A section with "showIf" hides the fields up to the next section. Send the values of the shown fields only.
 *
 * @param {Object[]} formFields
 * @param {Object} values
 * @returns {Object[]}
 */
function getShownFields(formFields, values) {
  const shown = []
  const shownNames = new Set()
  const isConditionMet = (condition) => {
    if (!condition) return true
    if (!shownNames.has(condition.field)) return false
    const value = (values || {})[condition.field]
    return condition.equals.some((expected) => (Array.isArray(value) ? value.includes(expected) : value === expected))
  }
  let isSectionShown = true
  for (const field of formFields || []) {
    if (field.type === 'section') {
      isSectionShown = isConditionMet(field.showIf)
      if (isSectionShown) shown.push(field)
      continue
    }
    if (isSectionShown && isConditionMet(field.showIf)) {
      shownNames.add(field.name)
      shown.push(field)
    }
  }
  return shown
}

/**
 * The values of the shown fields, to send to the server
 *
 * @param {Object[]} formFields
 * @param {Object} values
 * @returns {Object}
 */
function getValuesToSend(formFields, values) {
  const result = {}
  for (const field of getShownFields(formFields, values)) {
    if (field.type !== 'section') result[field.name] = values[field.name]
  }
  return result
}

/**
 * @param {Object} options
 * @param {(method: string, path: string, body?: Object) => Promise<*>} options.request sends a request to the server
 * with the user's token and returns the response body. When the status is 400 or more, it throws an Error with the response text
 * as message and the status as `status`.
 * @param {SupportedFeatures} options.supported
 */
function createPluginAppClient({ request, supported }) {
  if (typeof request !== 'function') throw new Error('request must be a function')
  const supportedTargets = new Set(supported?.extensionTargets || [])
  const supportedBlocks = new Set(supported?.pageBlockTypes || [])
  const supportedFields = new Set(supported?.formFieldTypes || [])

  /** @type {{ plugins: Object[], capabilities: Object|null, language: string|null }} */
  const state = { plugins: [], capabilities: null, language: null }

  const enc = encodeURIComponent
  const langQuery = () => (state.language ? `lang=${enc(state.language)}` : '')

  /**
   * @param {Object} plugin from GET /api/plugins/extensions
   * @param {string|null|undefined} key
   * @param {string} fallback
   */
  function translate(plugin, key, fallback) {
    const strings = plugin?.strings || {}
    return key && typeof strings[key] === 'string' ? strings[key] : fallback
  }

  /** Form fields the app cannot show, from a prompt or a page form */
  function unsupportedFields(formFields) {
    return (formFields || []).filter((field) => !supportedFields.has(field.type))
  }

  function translatePrompt(plugin, prompt) {
    if (!prompt) return null
    return {
      ...prompt,
      message: translate(plugin, prompt.messageKey, prompt.message || ''),
      formFields: (prompt.formFields || []).map((field) => translateField(plugin, field))
    }
  }

  function translateField(plugin, field) {
    const translated = { ...field, label: translate(plugin, field.labelKey, field.label) }
    if ('description' in field) translated.description = translate(plugin, field.descriptionKey, field.description)
    if ('placeholder' in field) translated.placeholder = translate(plugin, field.placeholderKey, field.placeholder)
    if (Array.isArray(field.options)) {
      translated.options = field.options.map((option) => ({ ...option, label: translate(plugin, option.labelKey, option.label) }))
    }
    return translated
  }

  return {
    /**
     * Load the plugins the user can use. Call it after login, when the app's language changes,
     * and when the socket event "plugins_updated" arrives.
     *
     * @param {string|null} [language] the app's language code, e.g. "de" or "pt-br"
     * @returns {Promise<boolean>} false when the server has plugins off, or sends a format this client does not know
     * @throws when the request fails for another reason, like a lost connection or an expired token. The plugins from the last load stay.
     */
    async load(language = null) {
      let data
      try {
        const query = language ? `lang=${enc(language)}` : ''
        data = await request('GET', `/api/plugins/extensions${query ? `?${query}` : ''}`)
      } catch (error) {
        // 404 when plugins are off on the server, or the server is older than plugins. Anything else says nothing
        // about plugins, so the app should try again instead of hiding them.
        if (error?.status !== 404) throw error
        state.plugins = []
        state.capabilities = null
        state.language = language || null
        return false
      }
      state.language = language || null
      state.capabilities = data?.capabilities || null
      state.plugins = Array.isArray(data?.plugins) ? data.plugins : []
      if (!this.isCompatible()) {
        state.plugins = []
        return false
      }
      return true
    },

    /** @returns {boolean} the server sends extensions, panels and pages in a format this client knows */
    isCompatible() {
      const version = state.capabilities?.version
      return Number.isInteger(version) && version <= KNOWN_FORMAT_VERSION
    },

    /** @returns {Object|null} what the server can send, from the last load */
    getCapabilities() {
      return state.capabilities
    },

    /**
     * Extensions for a target the app supports, in the order the server sent them
     *
     * @param {string} target e.g. "item.detail.actions"
     * @returns {AppExtension[]}
     */
    getExtensions(target) {
      if (!supportedTargets.has(target)) return []
      const result = []
      for (const plugin of state.plugins) {
        for (const extension of plugin.extensions || []) {
          if (extension.target !== target) continue
          const prompt = translatePrompt(plugin, extension.prompt)
          result.push({
            pluginId: plugin.id,
            pluginName: plugin.name,
            name: extension.name,
            target: extension.target,
            label: translate(plugin, extension.labelKey, extension.label),
            prompt,
            canRunInApp: !prompt || unsupportedFields(prompt.formFields).length === 0
          })
        }
      }
      return result
    },

    /** @returns {AppPage[]} pages the user can open */
    getPages() {
      const result = []
      for (const plugin of state.plugins) {
        for (const page of plugin.pages || []) {
          result.push({ pluginId: plugin.id, pluginName: plugin.name, name: page.name, label: translate(plugin, page.labelKey, page.label), icon: page.icon || null, type: page.type === 'html' ? 'html' : 'blocks' })
        }
      }
      return result
    },

    /**
     * Run an action extension
     *
     * @param {AppExtension} extension
     * @param {string} entityId the library item id for "item.*" targets, the episode id for "episode.actions",
     * the library id for "library.toolbar.actions", the series id for "series.actions" and the author id for "author.actions"
     * @param {Object} [values] the prompt's form values
     * @returns {Promise<{ message: string|null }>} the message to show. Throws with the server's reason when the action fails.
     */
    async runAction(extension, entityId, values = {}) {
      const result = await request('POST', `/api/plugins/${enc(extension.pluginId)}/action`, { extension: extension.name, entityId, data: values })
      return { message: typeof result?.message === 'string' && result.message ? result.message : null }
    },

    /**
     * Load a panel, e.g. for "item.detail.panel"
     *
     * @param {AppExtension} extension
     * @param {string} entityId the library item id
     * @returns {Promise<{ title: string|null, text: string|null, rows: { label: string, value: string }[], links: { label: string, url: string }[] }|null>}
     * null when the plugin has nothing to show for the item
     */
    async loadPanel(extension, entityId) {
      const result = await request('GET', `/api/plugins/${enc(extension.pluginId)}/panels/${enc(extension.name)}?entityId=${enc(entityId)}`)
      return result?.panel || null
    },

    /**
     * Load a page. Blocks of types the app cannot show are left out, and forms with fields it cannot show are
     * marked, so the app can offer to open the page in the web client.
     *
     * @param {{ pluginId: string, name: string }} page
     * @returns {Promise<{ title: string|null, label: string, blocks: Object[], hasUnsupported: boolean }>}
     */
    async loadPage(page) {
      const query = langQuery()
      const result = await request('GET', `/api/plugins/${enc(page.pluginId)}/pages/${enc(page.name)}${query ? `?${query}` : ''}`)
      return this.filterPage(page.pluginId, result)
    },

    /**
     * Submit a page form, or click a page button or row action
     *
     * @param {{ pluginId: string, name: string }} page
     * @param {{ action: string, rowId?: string|null, values?: Object|null }} input
     * @returns {Promise<{ message: string|null }>}
     */
    async runPageAction(page, { action, rowId = null, values = null }) {
      const body = { action }
      if (rowId !== null) body.rowId = rowId
      if (values !== null) body.values = values
      if (state.language) body.lang = state.language
      const result = await request('POST', `/api/plugins/${enc(page.pluginId)}/pages/${enc(page.name)}/action`, body)
      return { message: typeof result?.message === 'string' && result.message ? result.message : null }
    },

    /**
     * @param {string} pluginId
     * @param {{ page: Object, content: { title?: string|null, blocks: Object[] } }} result from GET /api/plugins/:id/pages/:page
     */
    filterPage(pluginId, result) {
      const plugin = state.plugins.find((p) => p.id === pluginId)
      let hasUnsupported = false
      const blocks = []
      for (const block of result?.content?.blocks || []) {
        if (!supportedBlocks.has(block.type)) {
          hasUnsupported = true
          continue
        }
        if (block.type === 'form') {
          const formFields = (block.formFields || []).map((field) => translateField(plugin, field))
          const canShow = unsupportedFields(formFields).length === 0
          if (!canShow) hasUnsupported = true
          blocks.push({ ...block, formFields, canShow })
        } else {
          blocks.push(block)
        }
      }
      const pageInfo = result?.page || {}
      return { title: result?.content?.title || null, label: translate(plugin, pageInfo.labelKey, pageInfo.label || ''), blocks, hasUnsupported }
    },

    /**
     * The address of a plugin page in the web client, for pages and forms the app cannot show.
     * The user may have to log in to the web client there.
     *
     * @param {string} serverAddress the server's address with its base path, e.g. "https://abs.example.com/audiobookshelf"
     * @param {{ pluginId: string, name: string }} page
     */
    webClientPageUrl(serverAddress, page) {
      return `${serverAddress.replace(/\/+$/, '')}/plugins/${enc(page.pluginId)}/${enc(page.name)}`
    }
  }
}

module.exports = { createPluginAppClient, getFormDefaults, getShownFields, getValuesToSend, KNOWN_FORMAT_VERSION }
