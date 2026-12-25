// @ts-check
/**
 * Test kit for Audiobookshelf plugins that use plugin API version 1.
 *
 * Runs a plugin's hooks with a context like the one the server passes, without a server: settings,
 * storage, users, library items, server events and logs are kept in memory. Values are copied as JSON
 * between the test and the plugin, as between the server and a plugin process, and the kit checks
 * permissions like the server does. It has no dependencies.
 *
 *   const { createPluginTester } = require('./sdk/plugin-test-kit')
 *   const tester = createPluginTester(__dirname, { config: { greeting: 'Hi' } })
 *   await tester.start()
 *   const result = await tester.run('onAction', { user: { id: 'u1', username: 'alice', type: 'user' } }, 'sayHello', 'item.detail.actions', {})
 *   await tester.stop()
 *
 * What it does not do: check form values against the form fields, check what onPage, onPanel,
 * onRequest and onMetadataSearch return, or limit the network. The server does, and shows the
 * errors in the plugin's log on its settings page.
 */

const fs = require('fs')
const os = require('os')
const Path = require('path')
const util = require('util')

/**
 * @typedef {import('./audiobookshelf-plugin').PluginManifest} PluginManifest
 * @typedef {import('./audiobookshelf-plugin').PluginHooks} PluginHooks
 * @typedef {import('./audiobookshelf-plugin').PluginContext} PluginContext
 * @typedef {import('./audiobookshelf-plugin').PluginStorage} PluginStorage
 * @typedef {import('./audiobookshelf-plugin').LibraryItem} LibraryItem
 * @typedef {import('./audiobookshelf-plugin').ServerEventName} ServerEventName
 * @typedef {import('./audiobookshelf-plugin').FormField} FormField
 *
 * @typedef LoadedPlugin
 * @property {string} path absolute path of the plugin folder
 * @property {PluginManifest} manifest
 * @property {Partial<PluginHooks>} hooks what index.js exports
 *
 * @typedef TestUser A user the plugin can find, with their settings for the plugin and its storage for them
 * @property {string} id
 * @property {string} username
 * @property {string} type root, admin, user or guest
 * @property {boolean} [isActive] defaults to true
 * @property {{ update?: boolean, delete?: boolean, download?: boolean, upload?: boolean }} [permissions] what they can do. Defaults to what new accounts of their type can do.
 * @property {string[]} [hiddenLibraryItemIds] ids of library items they cannot access: libraryItems.get(id, { userId }) returns null
 * @property {Object<string, any>} [config] their saved settings for the plugin ("userConfig" in manifest.json)
 * @property {Object<string, any>} [storage] the plugin's storage for them
 *
 * @typedef TesterOptions
 * @property {Object<string, any>} [config] saved settings. Defaults of the "config" form fields are filled in.
 * @property {Object<string, any>} [storage] the plugin's storage
 * @property {TestUser[]} [users] users that context.users finds
 * @property {LibraryItem[]|Object[]} [libraryItems] library items that context.libraryItems.get finds
 * @property {number} [timeoutMs] how long a hook can run before context.signal aborts and run() throws. Defaults to 30 seconds.
 * @property {boolean} [isDev] context.plugin.isDev. Defaults to true.
 * @property {*} [internals] context.internals, for plugins with the "fullAccess" permission
 *
 * @typedef {{ data: Object<string, any>, queue?: Promise<void> }} StorageHolder stored values, replaced on each write, and the writes that are not done
 *
 * @typedef LogEntry
 * @property {'debug'|'info'|'warn'|'error'} level
 * @property {string} message
 *
 * @typedef {{ id: string, username: string, type: string, permissions?: TestUser['permissions'] }} UserInput a user: id, username and type (root, admin, user or guest)
 *
 * @typedef {Object<string, any> & { user?: UserInput|string }} ContextProps Properties to add to the context of a hook,
 * like the libraryItem of onAction. `user` can be a user object or the id of one of the users.
 */

const EVENT_NAMES = Object.freeze(['libraryItem.added', 'libraryItem.updated', 'libraryItem.removed', 'podcastEpisode.downloaded', 'library.scanFinished', 'mediaProgress.updated', 'mediaProgress.finished', 'playbackSession.started', 'playbackSession.closed', 'user.login'])
const HOOK_NAMES = Object.freeze(['init', 'shutdown', 'onAction', 'onConfigSave', 'onPanel', 'onJob', 'onRequest', 'onMetadataSearch', 'onUserConfigSave', 'onPage', 'onPageAction'])
const PANEL_TARGETS = ['item.detail.panel']
const STORAGE_MAX_LENGTH = 1024 * 1024
const STORAGE_KEY_MAX_LENGTH = 200
const DEFAULT_TIMEOUT_MS = 30000
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * A copy of a value as JSON, as values are copied between the server and a plugin process
 *
 * @param {*} value
 * @param {string} what for the error message
 * @returns {*}
 */
function toJson(value, what) {
  if (value === undefined) return undefined
  let json
  try {
    json = JSON.stringify(value)
  } catch (error) {
    throw new Error(`${what} is not JSON: ${error.message}`)
  }
  return json === undefined ? undefined : JSON.parse(json)
}

/**
 * @param {FormField[]|undefined|null} formFields
 * @returns {Object<string, any>} the value of each field when nothing was saved, as the server sets them
 */
function getDefaultValues(formFields) {
  /** @type {Object<string, any>} */
  const values = {}
  for (const field of formFields || []) {
    if (field.type === 'section') continue
    const multiple = field.type === 'tags' || ('multiple' in field && !!field.multiple)
    let empty = null
    if (field.type === 'checkbox') empty = false
    else if (multiple) empty = []
    else if (['text', 'textarea', 'password'].includes(field.type)) empty = ''
    values[field.name] = 'default' in field && field.default !== undefined && field.default !== null ? structuredClone(field.default) : empty
  }
  return values
}

/**
 * @param {*} key
 */
function checkStorageKey(key) {
  if (typeof key !== 'string' || !key || key.length > STORAGE_KEY_MAX_LENGTH) {
    throw new Error(`storage key must be a string of 1 to ${STORAGE_KEY_MAX_LENGTH} characters`)
  }
}

/**
 * Storage with the rules of the server: keys of 1 to 200 characters, JSON values, at most 1 MiB of JSON.
 * As on the server, writes happen one after another and take a moment, and until then `get` returns the old value.
 *
 * @param {StorageHolder} holder
 * @param {Object} [options]
 * @param {boolean} [options.isSnapshot] the storage of a user: read when the hook starts or users.storage() is called, and after its own writes
 * @returns {PluginStorage}
 */
function createStorage(holder, { isSnapshot = false } = {}) {
  let snapshot = holder.data
  const read = () => (isSnapshot ? snapshot : holder.data)
  /**
   * @param {Object<string, any>} data
   * @param {string} key
   */
  const valueOf = (data, key) => (Object.prototype.hasOwnProperty.call(data, key) ? structuredClone(data[key]) : undefined)
  /**
   * @param {string} key
   * @param {(value: any) => any} getValue
   */
  const write = (key, getValue) => {
    const result = (holder.queue || Promise.resolve()).then(async () => {
      await new Promise((resolve) => setImmediate(resolve))
      const value = getValue(valueOf(holder.data, key))
      if (typeof value?.then === 'function') throw new Error('The function for update cannot be async: get what it needs first')
      const { [key]: _, ...others } = holder.data
      let next = others
      if (value !== undefined) {
        const jsonValue = toJson(value, `The value for "${key}"`)
        if (jsonValue === undefined) throw new Error('value must be JSON (string, number, boolean, null, array or object)')
        next = { ...holder.data, [key]: jsonValue }
      }
      if (JSON.stringify(next).length > STORAGE_MAX_LENGTH) throw new Error(`Plugin storage cannot be bigger than ${STORAGE_MAX_LENGTH} characters of JSON`)
      holder.data = next
      snapshot = next
    })
    holder.queue = result.catch(() => {})
    return result
  }
  return {
    get: (key) => {
      checkStorageKey(key)
      return valueOf(read(), key)
    },
    getAll: () => structuredClone(read()),
    set: async (key, value) => {
      checkStorageKey(key)
      const jsonValue = toJson(value, `The value for "${key}"`)
      if (value !== undefined && jsonValue === undefined) throw new Error('value must be JSON (string, number, boolean, null, array or object)')
      return write(key, () => jsonValue)
    },
    update: async (key, fn) => {
      checkStorageKey(key)
      if (typeof fn !== 'function') throw new Error('update needs a function that returns the new value')
      return write(key, fn)
    },
    delete: async (key) => {
      checkStorageKey(key)
      return write(key, () => undefined)
    }
  }
}

/**
 * Read a plugin folder like the server does: manifest.json, and the hooks index.js exports.
 * Checks that the plugin uses plugin API version 1 and exports the hooks its manifest needs.
 * index.js is loaded again on each call.
 *
 * @param {string} pluginPath folder with manifest.json and index.js
 * @returns {LoadedPlugin}
 */
function loadPlugin(pluginPath) {
  const path = Path.resolve(pluginPath)
  const manifestPath = Path.join(path, 'manifest.json')
  if (!fs.existsSync(manifestPath)) throw new Error(`manifest.json not found in ${path}`)
  /** @type {PluginManifest} */
  let manifest
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`manifest.json is not valid JSON: ${error.message}`)
  }
  if (!isPlainObject(manifest)) throw new Error('manifest.json must be a JSON object')
  if (typeof manifest.id !== 'string' || !UUID_REGEX.test(manifest.id)) throw new Error('"id" in manifest.json must be a UUID')
  if (typeof manifest.name !== 'string' || !manifest.name.trim()) throw new Error('"name" in manifest.json is required')
  if (manifest.apiVersion !== 1) throw new Error('The test kit is for plugins with "apiVersion": 1 in manifest.json')

  const indexPath = require.resolve(Path.join(path, 'index.js'))
  delete require.cache[indexPath]
  const exported = require(indexPath)
  /** @type {Partial<PluginHooks>} */
  const hooks = {}
  for (const name of HOOK_NAMES) {
    if (exported && typeof exported[name] === 'function') hooks[name] = exported[name]
  }
  if (!hooks.init) throw new Error('index.js must export an "init" function')

  const extensions = manifest.extensions || []
  /** @type {[string, boolean, string][]} */
  const needs = [
    ['onAction', extensions.some((ext) => !PANEL_TARGETS.includes(ext.target)), 'action extensions'],
    ['onPanel', extensions.some((ext) => PANEL_TARGETS.includes(ext.target)), 'panel extensions'],
    ['onJob', !!manifest.jobs?.length, 'jobs'],
    ['onRequest', !!manifest.routes?.length, 'routes'],
    ['onMetadataSearch', !!manifest.metadataProviders?.length, 'metadata providers'],
    ['onPage', !!manifest.pages?.length, 'pages']
  ]
  for (const [hook, isNeeded, what] of needs) {
    if (isNeeded && !hooks[hook]) throw new Error(`index.js must export an "${hook}" function when the manifest has ${what}`)
  }
  return { path, manifest, hooks }
}

/**
 * Run a plugin's hooks in tests, with settings, storage, users, events and logs kept in memory
 *
 * @param {string|LoadedPlugin} plugin the plugin folder, or a plugin from loadPlugin
 * @param {TesterOptions} [options]
 */
function createPluginTester(plugin, options = {}) {
  const loaded = typeof plugin === 'string' ? loadPlugin(plugin) : plugin
  const { manifest, hooks } = loaded
  const permissions = manifest.permissions || {}
  const fullAccess = !!permissions.fullAccess
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  let config = { ...getDefaultValues(manifest.config?.formFields), ...toJson(options.config || {}, 'config') }
  /** @type {StorageHolder} */
  const storage = { data: toJson(options.storage || {}, 'storage') }
  /** @type {Map<string, { user: TestUser, config: Object<string, any>|null, storage: StorageHolder }>} */
  const users = new Map()
  for (const user of options.users || []) {
    users.set(user.id, { user: toJson(user, 'user'), config: user.config ? toJson(user.config, 'user config') : null, storage: { data: toJson(user.storage || {}, 'user storage') } })
  }
  /** @type {Map<string, Object>} */
  const libraryItems = new Map()
  for (const item of options.libraryItems || []) libraryItems.set(item.id, toJson(item, 'library item'))

  /** @type {LogEntry[]} */
  const logs = []
  /** @type {Map<string, Set<{ handler: Function }>>} */
  const eventHandlers = new Map()
  /** @type {Set<AbortController>} */
  const runningHooks = new Set()
  /** @type {string|null} */
  let dataPath = null
  let isRunning = false

  /** @param {string} permission */
  const requirePermission = (permission) => {
    if (!fullAccess && !permissions[permission]) throw new Error(`The plugin needs the "${permission}" permission for this: add "${permission}": true to "permissions" in manifest.json`)
  }
  /** @param {'debug'|'info'|'warn'|'error'} level */
  const log =
    (level) =>
    (...args) => {
      logs.push({ level, message: util.format(...args) })
    }
  const userConfigOf = (entry) => ({ ...getDefaultValues(manifest.userConfig?.formFields), ...(entry.config || {}) })
  /** @param {string} userId */
  const getUserEntry = (userId) => {
    let entry = users.get(userId)
    if (!entry) throw new Error(`User "${userId}" not found`)
    return entry
  }
  const toPlainUser = (user) => ({ id: user.id, username: user.username, type: user.type })
  /** @param {TestUser|UserInput} user */
  const toHookUser = (user) => {
    const isAdminOrUp = user.type === 'root' || user.type === 'admin'
    return { ...toPlainUser(user), permissions: { update: isAdminOrUp, delete: user.type === 'root', download: true, upload: isAdminOrUp, ...user.permissions } }
  }
  /** Wait for writes the plugin did not wait for, so tests can check tester.storage right after a hook */
  const waitForWrites = () => Promise.all([storage, ...[...users.values()].map((entry) => entry.storage)].map((holder) => holder.queue))

  /**
   * A context like the one the server passes to hooks
   *
   * @param {ContextProps} [props]
   * @param {AbortSignal} [signal]
   * @returns {PluginContext & Object<string, any>}
   */
  const createContext = (props = {}, signal) => {
    const { user, ...rest } = props
    /** @type {Object<string, any>} */
    const userProps = {}
    if (user !== undefined && user !== null) {
      const hookUser = typeof user === 'string' ? toHookUser(getUserEntry(user).user) : toJson(toHookUser(user), 'user')
      let entry = users.get(hookUser.id)
      if (!entry) {
        entry = { user: { ...hookUser, isActive: true }, config: null, storage: { data: {} } }
        users.set(hookUser.id, entry)
      }
      userProps.user = hookUser
      userProps.userConfig = userConfigOf(entry)
      userProps.userStorage = createStorage(entry.storage, { isSnapshot: true })
    }
    const context = {
      apiVersion: /** @type {1} */ (1),
      plugin: {
        id: manifest.id.toLowerCase(),
        name: manifest.name,
        version: manifest.version,
        path: loaded.path,
        isDev: options.isDev ?? true,
        get dataPath() {
          if (!dataPath) dataPath = fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-plugin-test-'))
          return dataPath
        }
      },
      log: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
      events: {
        names: EVENT_NAMES,
        on: (name, handler) => {
          if (!EVENT_NAMES.includes(name)) throw new Error(`Unknown server event "${name}". Events: ${EVENT_NAMES.join(', ')}`)
          if (typeof handler !== 'function') throw new Error('Event handler must be a function')
          if (!fullAccess && !(permissions.events || []).includes(name)) throw new Error(`The plugin cannot subscribe to "${name}": add it to "permissions.events" in manifest.json`)
          let handlers = eventHandlers.get(name)
          if (!handlers) eventHandlers.set(name, (handlers = new Set()))
          const entry = { handler }
          handlers.add(entry)
          return () => {
            handlers.delete(entry)
          }
        }
      },
      storage: createStorage(storage),
      getConfig: () => structuredClone(config),
      libraryItems: {
        get: async (id, options) => {
          if (options !== undefined && !isPlainObject(options)) throw new Error('The options of libraryItems.get must be an object, like { userId: context.user.id }')
          requirePermission('libraryItems')
          if (options && 'userId' in options) {
            const entry = typeof options.userId === 'string' ? users.get(options.userId) : null
            if (!entry || entry.user.isActive === false || entry.user.hiddenLibraryItemIds?.includes(id)) return null
          }
          return typeof id === 'string' && libraryItems.has(id) ? structuredClone(libraryItems.get(id)) : null
        }
      },
      users: {
        get: async (id) => {
          requirePermission('users')
          const entry = typeof id === 'string' ? users.get(id) : null
          return entry ? { ...toPlainUser(entry.user), isActive: entry.user.isActive !== false } : null
        },
        getConfig: async (userId) => {
          const entry = typeof userId === 'string' ? users.get(userId) : null
          return entry ? userConfigOf(entry) : null
        },
        listWithConfig: async () => [...users.values()].filter((entry) => entry.config && entry.user.isActive !== false).map((entry) => ({ user: toPlainUser(entry.user), config: userConfigOf(entry) })),
        storage: async (userId) => createStorage(getUserEntry(userId).storage, { isSnapshot: true })
      },
      ...userProps,
      ...toJson(rest, 'context props'),
      signal
    }
    Object.defineProperty(context, 'internals', {
      enumerable: false,
      get() {
        if (!fullAccess) throw new Error('context.internals is only available to plugins with the "fullAccess" permission, which run inside the server')
        if (options.internals === undefined) throw new Error('context.internals is not available in the test kit: pass "internals" in the options')
        return options.internals
      }
    })
    return /** @type {any} */ (context)
  }

  /**
   * Run a hook like the server does: with a context, JSON copies of the arguments, and a time limit.
   * Returns a JSON copy of what the hook returns. Throws what the hook throws.
   *
   * @param {string} hookName
   * @param {ContextProps} [props] properties to add to the context, like `user` and `libraryItem` for onAction
   * @param {...any} args the hook arguments after the context
   * @returns {Promise<any>}
   */
  const run = async (hookName, props = {}, ...args) => {
    if (!HOOK_NAMES.includes(hookName)) throw new Error(`Unknown hook "${hookName}". Hooks: ${HOOK_NAMES.join(', ')}`)
    const hook = hooks[hookName]
    if (typeof hook !== 'function') throw new Error(`The plugin has no ${hookName} hook`)
    if (!isRunning && hookName !== 'init') throw new Error('Call start() before running hooks: the server only calls hooks of a running plugin')

    const controller = new AbortController()
    runningHooks.add(controller)
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer
    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(`${hookName} timed out after ${timeoutMs} ms`)
        controller.abort(error)
        reject(error)
      }, timeoutMs)
    })
    try {
      const context = createContext(props, controller.signal)
      const value = await Promise.race([Promise.resolve().then(() => hook(context, ...toJson(args, 'The hook arguments'))), timedOut])
      return toJson(value, `What ${hookName} returned`)
    } finally {
      clearTimeout(timer)
      runningHooks.delete(controller)
      await waitForWrites()
    }
  }

  const tester = {
    /** The plugin, as loadPlugin read it */
    plugin: loaded,
    /** What the plugin logged with context.log */
    logs,
    createContext,
    run,

    /** Start the plugin: run init, like the server does when the plugin starts */
    async start() {
      if (isRunning) throw new Error('The plugin is already running')
      isRunning = true
      try {
        await run('init')
      } catch (error) {
        isRunning = false
        eventHandlers.clear()
        throw error
      }
    },

    /** Stop the plugin: run shutdown, then remove its event handlers and its data folder */
    async stop() {
      if (!isRunning) return
      for (const controller of runningHooks) controller.abort(new Error('The plugin stopped'))
      try {
        if (hooks.shutdown) await run('shutdown')
      } finally {
        isRunning = false
        eventHandlers.clear()
        if (dataPath) fs.rmSync(dataPath, { recursive: true, force: true })
        dataPath = null
      }
    },

    /**
     * Send a server event to the handlers the plugin added with context.events.on, and wait for them.
     * Errors in handlers are logged, as the server does, and returned.
     *
     * @param {ServerEventName} name
     * @param {Object} payload
     * @returns {Promise<{ handlers: number, errors: Error[] }>}
     */
    async emit(name, payload) {
      if (!EVENT_NAMES.includes(name)) throw new Error(`Unknown server event "${name}". Events: ${EVENT_NAMES.join(', ')}`)
      const handlers = [...(eventHandlers.get(name) || [])]
      /** @type {Error[]} */
      const errors = []
      await Promise.all(
        handlers.map(({ handler }) =>
          Promise.resolve()
            .then(() => handler(toJson(payload, 'The event payload')))
            .catch((error) => {
              errors.push(error)
              log('error')(`Handler for "${name}" failed:`, error)
            })
        )
      )
      await waitForWrites()
      return { handlers: handlers.length, errors }
    },

    /**
     * Save settings like an admin on the plugin settings page: onConfigSave runs first, and can reject them.
     * The values are not checked against the form fields here.
     *
     * @param {Object<string, any>} values
     * @returns {Promise<{ success: boolean, message: string|null }>}
     */
    async saveConfig(values) {
      const next = { ...config, ...toJson(values, 'config') }
      if (isRunning && hooks.onConfigSave) {
        const result = await run('onConfigSave', {}, next)
        if (isPlainObject(result) && result.error) return { success: false, message: String(result.error) }
        config = next
        return { success: true, message: isPlainObject(result) && typeof result.message === 'string' ? result.message : null }
      }
      config = next
      return { success: true, message: null }
    },

    /**
     * Save a user's settings like the user on their account page: onUserConfigSave runs first, and can reject them
     *
     * @param {UserInput|string} user a user or the id of one of the users
     * @param {Object<string, any>} values
     * @returns {Promise<{ success: boolean, message: string|null }>}
     */
    async saveUserConfig(user, values) {
      const userId = typeof user === 'string' ? user : user.id
      if (typeof user !== 'string' && !users.has(userId)) users.set(userId, { user: { ...toPlainUser(user), isActive: true }, config: null, storage: { data: {} } })
      const entry = getUserEntry(userId)
      const next = { ...userConfigOf(entry), ...toJson(values, 'user config') }
      let message = null
      if (isRunning && hooks.onUserConfigSave) {
        const result = await run('onUserConfigSave', { user: userId }, next)
        if (isPlainObject(result) && result.error) return { success: false, message: String(result.error) }
        if (isPlainObject(result) && typeof result.message === 'string') message = result.message
      }
      entry.config = next
      return { success: true, message }
    },

    /** The saved settings */
    get config() {
      return structuredClone(config)
    },
    /** The plugin's storage */
    get storage() {
      return structuredClone(storage.data)
    },
    /**
     * @param {string} userId
     * @returns {Object<string, any>} the plugin's storage for the user
     */
    getUserStorage(userId) {
      return structuredClone(getUserEntry(userId).storage.data)
    },
    /**
     * @param {ServerEventName} name
     * @returns {number} how many handlers the plugin has for the event
     */
    handlerCount(name) {
      return eventHandlers.get(name)?.size || 0
    },
    get isRunning() {
      return isRunning
    }
  }
  return tester
}

module.exports = { createPluginTester, loadPlugin, EVENT_NAMES, HOOK_NAMES }
