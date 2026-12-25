const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const TaskManager = require('../managers/TaskManager')
const ShareManager = require('../managers/ShareManager')
const RssFeedManager = require('../managers/RssFeedManager')

/** The JSON of a plugin's storage can be at most this long */
const STORAGE_MAX_LENGTH = 1024 * 1024
const STORAGE_KEY_MAX_LENGTH = 200

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * @typedef {import('../managers/PluginManager').PluginEntry} PluginEntry
 *
 * @typedef PluginApiV1
 * @property {1} apiVersion
 * @property {{ id: string, name: string, version: string, path: string, isDev: boolean }} plugin
 * @property {{ debug: Function, info: Function, warn: Function, error: Function }} log Writes to the server log, prefixed with the plugin name
 * @property {{ on: (name: string, handler: (payload: Object) => any) => (() => void), names: readonly string[] }} events
 * @property {{ get: (key: string) => any, set: (key: string, value: any) => Promise<void>, update: (key: string, fn: (value: any) => any) => Promise<void>, delete: (key: string) => Promise<void>, getAll: () => Object<string, any> }} storage
 * @property {() => Object<string, any>} getConfig The saved config, including password fields
 * @property {{ get: (id: string) => Promise<Object|null> }} libraryItems
 * @property {{ get: (id: string) => Promise<Object|null> }} users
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
 * The context passed to hooks of plugins with "apiVersion": 1.
 * Everything except `internals` is a stable API: it only changes with a new apiVersion.
 *
 * @param {import('../managers/PluginManager')} manager
 * @param {PluginEntry} entry
 * @param {Object} [extra] hook specific properties (e.g. user and libraryItem for onAction)
 * @returns {PluginApiV1}
 */
function createPluginApiV1(manager, entry, extra = {}) {
  const { manifest } = entry
  const prefix = `[Plugin:${manifest.name}]`

  const getStorage = () => (isPlainObject(entry.instance?.extraData) ? entry.instance.extraData : {})

  /**
   * Run storage writes one after another so they cannot overwrite each other
   *
   * @param {(storage: Object) => Object} update returns the new storage
   */
  const writeStorage = (update) => {
    const write = (entry.storageQueue || Promise.resolve()).then(async () => {
      if (!entry.instance) throw new Error('Plugin has no database record')
      const storage = update({ ...getStorage() })
      if (JSON.stringify(storage).length > STORAGE_MAX_LENGTH) {
        throw new Error(`Plugin storage cannot be bigger than ${STORAGE_MAX_LENGTH} characters of JSON`)
      }
      entry.instance.extraData = storage
      entry.instance.changed('extraData', true)
      await entry.instance.save()
    })
    entry.storageQueue = write.catch(() => {})
    return write
  }

  const checkKey = (key) => {
    if (typeof key !== 'string' || !key || key.length > STORAGE_KEY_MAX_LENGTH) {
      throw new Error(`storage key must be a string of 1 to ${STORAGE_KEY_MAX_LENGTH} characters`)
    }
  }

  return {
    apiVersion: 1,
    plugin: {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      path: entry.path,
      isDev: entry.isDev
    },
    log: {
      debug: (...args) => Logger.debug(prefix, ...args),
      info: (...args) => Logger.info(prefix, ...args),
      warn: (...args) => Logger.warn(prefix, ...args),
      error: (...args) => Logger.error(prefix, ...args)
    },
    events: {
      names: manager.eventNames,
      on: (name, handler) => manager.subscribe(entry, name, handler)
    },
    storage: {
      get: (key) => {
        checkKey(key)
        const storage = getStorage()
        return Object.prototype.hasOwnProperty.call(storage, key) ? structuredClone(storage[key]) : undefined
      },
      getAll: () => structuredClone(getStorage()),
      set: async (key, value) => {
        checkKey(key)
        if (value === undefined) {
          return writeStorage((storage) => {
            delete storage[key]
            return storage
          })
        }
        const jsonValue = toJsonValue(value)
        return writeStorage((storage) => ({ ...storage, [key]: jsonValue }))
      },
      update: async (key, fn) => {
        checkKey(key)
        if (typeof fn !== 'function') throw new Error('update needs a function that returns the new value')
        return writeStorage((storage) => {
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
        checkKey(key)
        return writeStorage((storage) => {
          delete storage[key]
          return storage
        })
      }
    },
    getConfig: () => structuredClone(isPlainObject(entry.instance?.config) ? entry.instance.config : {}),
    libraryItems: {
      get: async (id) => {
        if (typeof id !== 'string' || !id) return null
        const libraryItem = await Database.libraryItemModel.getExpandedById(id)
        return libraryItem ? libraryItem.toOldJSONExpanded() : null
      }
    },
    users: {
      get: async (id) => {
        if (typeof id !== 'string' || !id) return null
        const user = await Database.userModel.getUserById(id)
        return user ? { id: user.id, username: user.username, type: user.type, isActive: user.isActive } : null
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
    ...extra
  }
}

module.exports = {
  STORAGE_MAX_LENGTH,
  createPluginApiV1
}
