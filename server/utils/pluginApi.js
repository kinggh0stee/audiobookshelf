const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const TaskManager = require('../managers/TaskManager')
const ShareManager = require('../managers/ShareManager')
const RssFeedManager = require('../managers/RssFeedManager')

/** The JSON of a plugin's storage can be at most this long */
const STORAGE_MAX_LENGTH = 1024 * 1024
const STORAGE_KEY_MAX_LENGTH = 200

/** Plugins that were told that they still run after they were stopped */
const stoppedRuns = new WeakSet()

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * @typedef {import('../managers/PluginManager').PluginEntry} PluginEntry
 *
 * @typedef PluginStorageApi Key-value storage saved in the database. Values must be JSON.
 * @property {(key: string) => any} get
 * @property {() => Object<string, any>} getAll
 * @property {(key: string, value: any) => Promise<void>} set setting undefined deletes the key
 * @property {(key: string, fn: (value: any) => any) => Promise<void>} update set the value that fn makes from the stored value, with no other write in between
 * @property {(key: string) => Promise<void>} delete
 *
 * @typedef PluginPlainUser
 * @property {string} id
 * @property {string} username
 * @property {string} type
 *
 * @typedef PluginUsersApi
 * @property {(id: string) => Promise<(PluginPlainUser & { isActive: boolean })|null>} get
 * @property {(userId: string) => Promise<Object<string, any>|null>} getConfig the user's settings for the plugin (form "userConfig"), with defaults. null for an unknown user.
 * @property {() => Promise<{ user: PluginPlainUser, config: Object<string, any> }[]>} listWithConfig active users who saved settings for the plugin
 * @property {(userId: string) => Promise<PluginStorageApi>} storage the plugin's storage for a user
 *
 * @typedef PluginApiV1
 * @property {1} apiVersion
 * @property {{ id: string, name: string, version: string, path: string, isDev: boolean, dataPath: string }} plugin dataPath: a folder for the plugin's files, kept when the plugin is updated
 * @property {{ debug: Function, info: Function, warn: Function, error: Function }} log Writes to the server log, prefixed with the plugin name, and to the plugin's log
 * @property {{ on: (name: string, handler: (payload: Object) => any) => (() => void), names: readonly string[] }} events
 * @property {PluginStorageApi} storage
 * @property {() => Object<string, any>} getConfig The saved config, including password fields
 * @property {{ get: (id: string, options?: { userId?: string }) => Promise<Object|null> }} libraryItems with userId, null for items the user cannot access
 * @property {PluginUsersApi} users
 * @property {AbortSignal} [signal] In hooks: aborts when the hook times out or the plugin stops
 * @property {PluginPlainUser & { permissions: { update: boolean, delete: boolean, download: boolean, upload: boolean } }} [user] In hooks run for a user
 * @property {Object<string, any>} [userConfig] In hooks run for a user: their settings for the plugin
 * @property {PluginStorageApi} [userStorage] In hooks run for a user: the plugin's storage for them
 * @property {Object} internals Server modules. Not part of the stable API: they can change in any server release.
 */

/**
 * @param {*} value
 * @returns {*} a copy that is plain JSON
 * @throws if the value cannot be stored as JSON
 */
function toJsonValue(value) {
  const json = JSON.stringify(value)
  if (json === undefined) throw new Error('value must be JSON (string, number, boolean, null, array or object)')
  return JSON.parse(json)
}

/**
 * @param {*} key
 * @throws if the key is not a string of 1 to STORAGE_KEY_MAX_LENGTH characters
 */
function checkStorageKey(key) {
  if (typeof key !== 'string' || !key || key.length > STORAGE_KEY_MAX_LENGTH) {
    throw new Error(`storage key must be a string of 1 to ${STORAGE_KEY_MAX_LENGTH} characters`)
  }
}

/**
 * Run `fn` after the functions queued before with the same key, so writes to the same storage cannot overwrite each other
 *
 * @param {Map<string, Promise<void>>} queues
 * @param {string} key
 * @param {() => Promise<void>} fn
 */
function enqueue(queues, key, fn) {
  const result = (queues.get(key) || Promise.resolve()).then(fn)
  const settled = result.catch(() => {})
  queues.set(key, settled)
  settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return result
}

/**
 * Storage API over a JSON object saved in the database
 *
 * @param {Object} backend
 * @param {() => Object} backend.read the stored object as last saved
 * @param {(update: (storage: Object) => Object) => Promise<void>} backend.update apply an update to the latest stored object and save it
 * @returns {PluginStorageApi}
 */
function createStorageApi({ read, update }) {
  const write = (fn) =>
    update((storage) => {
      const next = fn({ ...storage })
      if (JSON.stringify(next).length > STORAGE_MAX_LENGTH) {
        throw new Error(`Plugin storage cannot be bigger than ${STORAGE_MAX_LENGTH} characters of JSON`)
      }
      return next
    })
  const remove = (key) =>
    write((storage) => {
      delete storage[key]
      return storage
    })

  return {
    get: (key) => {
      checkStorageKey(key)
      const storage = read()
      return Object.prototype.hasOwnProperty.call(storage, key) ? structuredClone(storage[key]) : undefined
    },
    getAll: () => structuredClone(read()),
    set: async (key, value) => {
      checkStorageKey(key)
      if (value === undefined) return remove(key)
      const jsonValue = toJsonValue(value)
      return write((storage) => ({ ...storage, [key]: jsonValue }))
    },
    update: async (key, fn) => {
      checkStorageKey(key)
      if (typeof fn !== 'function') throw new Error('update needs a function that returns the new value')
      return write((storage) => {
        const value = fn(Object.prototype.hasOwnProperty.call(storage, key) ? structuredClone(storage[key]) : undefined)
        if (value === undefined) {
          delete storage[key]
          return storage
        }
        if (typeof value?.then === 'function') throw new Error('The function for update cannot be async: get what it needs first')
        return { ...storage, [key]: toJsonValue(value) }
      })
    },
    delete: async (key) => {
      checkStorageKey(key)
      return remove(key)
    }
  }
}

/**
 * The plugin's storage for one user, saved in the pluginUserData table
 *
 * @param {import('../managers/PluginManager')} manager
 * @param {PluginEntry} entry
 * @param {string} userId
 * @param {Object|null|undefined} storage the user's storage as saved, if loaded
 * @param {() => boolean} isStopped the plugin stopped since it got this storage
 * @returns {PluginStorageApi}
 */
function createUserStorageApi(manager, entry, userId, storage, isStopped) {
  let snapshot = isPlainObject(storage) ? storage : {}
  return createStorageApi({
    read: () => snapshot,
    update: async (fn) => {
      if (isStopped()) return
      return manager.updateUserData(entry, userId, (userData) => {
        snapshot = fn(isPlainObject(userData.storage) ? userData.storage : {})
        userData.storage = snapshot
        userData.changed('storage', true)
      })
    }
  })
}

/**
 * @param {import('../models/User')|PluginPlainUser} user
 * @returns {PluginPlainUser}
 */
function toPlainUser(user) {
  return { id: user.id, username: user.username, type: user.type }
}

/**
 * The context passed to hooks of plugins with "apiVersion": 1.
 * Everything except `internals` is a stable API: it only changes with a new apiVersion.
 *
 * @param {import('../managers/PluginManager')} manager
 * @param {PluginEntry} entry
 * @param {Object} [extra] hook specific properties (e.g. user and libraryItem for onAction). `userStorage`, as
 * { userId, storage }, becomes the storage API.
 * @returns {PluginApiV1}
 */
function createPluginApiV1(manager, entry, extra = {}) {
  const { manifest } = entry
  const { runId } = entry

  /**
   * Code of a plugin inside the server goes on after it was stopped, for example a timer that it did not clear.
   * Its writes would replace what the new version of the plugin stored, so they are left out. They do not throw,
   * because an error in a timer stops the server.
   *
   * @returns {boolean}
   */
  const isStopped = () => {
    if (entry.runId === runId) return false
    if (!stoppedRuns.has(entry)) {
      stoppedRuns.add(entry)
      manager.logPlugin(entry, 'warn', `Plugin "${manifest.name}" still ran code after it was stopped. What it stores is not saved. Stop its timers and other work in "shutdown", or restart the server.`)
    }
    return true
  }

  const getStorage = () => (isPlainObject(entry.instance?.extraData) ? entry.instance.extraData : {})

  return {
    apiVersion: 1,
    plugin: {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      path: entry.path,
      isDev: entry.isDev,
      dataPath: manager.getDataPath(entry)
    },
    log: {
      debug: (...args) => manager.logFromPlugin(entry, 'debug', args),
      info: (...args) => manager.logFromPlugin(entry, 'info', args),
      warn: (...args) => manager.logFromPlugin(entry, 'warn', args),
      error: (...args) => manager.logFromPlugin(entry, 'error', args)
    },
    events: {
      names: manager.eventNames,
      on: (name, handler) => (isStopped() ? () => {} : manager.subscribe(entry, name, handler))
    },
    storage: createStorageApi({
      read: getStorage,
      update: async (fn) => {
        if (isStopped()) return
        return enqueue(manager.storageQueues, `plugin:${manifest.id}`, async () => {
          if (!entry.instance) throw new Error('Plugin has no database record')
          entry.instance.extraData = fn(getStorage())
          entry.instance.changed('extraData', true)
          await entry.instance.save()
        })
      }
    }),
    getConfig: () => structuredClone(isPlainObject(entry.instance?.config) ? entry.instance.config : {}),
    libraryItems: {
      get: async (id, options) => {
        if (options !== undefined && !isPlainObject(options)) throw new Error('The options of libraryItems.get must be an object, like { userId: context.user.id }')
        if (typeof id !== 'string' || !id) return null
        const libraryItem = await Database.libraryItemModel.getExpandedById(id)
        if (!libraryItem) return null
        // A userId that is there but empty is a mistake in the plugin, so it finds nothing
        if (options && 'userId' in options) {
          const user = typeof options.userId === 'string' && options.userId ? await Database.userModel.getUserById(options.userId) : null
          if (!user?.isActive || !user.checkCanAccessLibraryItem(libraryItem)) return null
        }
        return libraryItem.toOldJSONExpanded()
      }
    },
    users: {
      get: async (id) => {
        if (typeof id !== 'string' || !id) return null
        const user = await Database.userModel.getUserById(id)
        return user ? { ...toPlainUser(user), isActive: user.isActive } : null
      },
      getConfig: async (userId) => {
        if (typeof userId !== 'string' || !userId || !(await Database.userModel.getUserById(userId))) return null
        return manager.getUserConfig(entry, await manager.getUserData(entry, userId))
      },
      listWithConfig: () => manager.listUsersWithConfig(entry),
      storage: async (userId) => {
        if (typeof userId !== 'string' || !userId || !(await Database.userModel.getUserById(userId))) {
          throw new Error(`User "${userId}" not found`)
        }
        const userData = await manager.getUserData(entry, userId)
        return createUserStorageApi(manager, entry, userId, userData?.storage, isStopped)
      }
    },
    internals: {
      Logger,
      Database,
      SocketAuthority,
      TaskManager,
      ShareManager,
      RssFeedManager,
      PodcastManager: manager.podcastManager
    },
    ...extra,
    ...(isPlainObject(extra.userStorage) ? { userStorage: createUserStorageApi(manager, entry, extra.userStorage.userId, extra.userStorage.storage, isStopped) } : {})
  }
}

module.exports = {
  STORAGE_MAX_LENGTH,
  createPluginApiV1,
  enqueue,
  toPlainUser
}
