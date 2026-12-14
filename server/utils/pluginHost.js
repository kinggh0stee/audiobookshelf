'use strict'
/**
 * Runs one plugin in its own Node.js process.
 *
 * PluginProcess (pluginProcess.js) starts this file with child_process.fork and talks to it
 * over the IPC channel: the server calls the plugin's hooks, and the plugin API in this process
 * asks the server for anything it does not have here (storage writes, users, library items, events).
 *
 * This file must only require Node.js built-in modules: with Node's permission model the process
 * can only read this file, the plugin's folder and the plugin's data folder.
 *
 * Messages from the server: start, hook, abort, event, apiResult, config, ping, exit
 * Messages to the server: ready, loaded, loadFailed, hookResult, api, subscribe, unsubscribe, log, pong
 */

const net = require('net')
const dgram = require('dgram')
const util = require('util')
const Path = require('path')

const ReflectApply = Reflect.apply
const STORAGE_KEY_MAX_LENGTH = 200

/**
 * @typedef HostPattern
 * @property {boolean} anyHost
 * @property {boolean} subdomains matches subdomains of `host`, not `host` itself
 * @property {string} host
 * @property {number|null} port null for any port
 */

/**
 * @param {string} host
 * @returns {string} lower case, without brackets around IPv6 addresses and without a trailing dot
 */
function normalizeHost(host) {
  let normalized = String(host).trim().toLowerCase()
  if (normalized.startsWith('[') && normalized.endsWith(']')) normalized = normalized.slice(1, -1)
  if (normalized.endsWith('.')) normalized = normalized.slice(0, -1)
  return normalized
}

/**
 * Parse a host pattern from the manifest ("api.example.com", "*.example.com:443", "[::1]:8080", "*")
 *
 * @param {string} pattern
 * @returns {HostPattern|null}
 */
function parseHostPattern(pattern) {
  if (typeof pattern !== 'string' || !pattern) return null
  let host = pattern
  let port = null
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    if (end < 0) return null
    const rest = host.slice(end + 1)
    host = host.slice(1, end)
    if (rest) {
      if (!/^:\d{1,5}$/.test(rest)) return null
      port = Number(rest.slice(1))
    }
  } else {
    const colon = host.lastIndexOf(':')
    if (colon >= 0) {
      if (!/^\d{1,5}$/.test(host.slice(colon + 1))) return null
      port = Number(host.slice(colon + 1))
      host = host.slice(0, colon)
    }
  }
  if (port !== null && (port < 1 || port > 65535)) return null
  if (host === '*') return { anyHost: true, subdomains: false, host: '', port }
  const subdomains = host.startsWith('*.')
  if (subdomains) host = host.slice(2)
  host = normalizeHost(host)
  if (!host) return null
  return { anyHost: false, subdomains, host, port }
}

/**
 * @param {HostPattern[]} patterns
 * @param {string} host
 * @param {number} port
 * @returns {boolean}
 */
function isHostAllowed(patterns, host, port) {
  const normalized = normalizeHost(host)
  return patterns.some((pattern) => {
    if (pattern.port !== null && pattern.port !== port) return false
    if (pattern.anyHost) return true
    if (pattern.subdomains) return normalized.endsWith(`.${pattern.host}`)
    return normalized === pattern.host
  })
}

/**
 * Where a net.Socket connect call goes, from the arguments of socket.connect
 *
 * @param {any[]} args
 * @returns {{ path: string } | { host: string, port: number }}
 */
function getConnectTarget(args) {
  // net.connect and http agents pass arguments that net normalized before: [options, callback]
  let options = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (options !== null && typeof options === 'object') {
    if (options.path !== undefined && options.path !== null) return { path: String(options.path) }
    return { host: options.host ? String(options.host) : 'localhost', port: Number(options.port) }
  }
  // socket.connect(path) for a unix socket or named pipe, socket.connect(port, host)
  if (typeof options === 'string' && !/^\d+$/.test(options)) return { path: options }
  return { host: typeof args[1] === 'string' && args[1] ? args[1] : 'localhost', port: Number(options) }
}

/**
 * @param {string} message
 * @returns {Error}
 */
function networkError(message) {
  const error = new Error(message)
  error.code = 'ERR_PLUGIN_NETWORK'
  return error
}

/**
 * Limit outgoing connections to the hosts the plugin is allowed to connect to, and block
 * listening on ports and UDP. Node's permission model has no network rules, so this checks
 * connections in Node's own net module: fetch, http, https, tls, WebSocket and libraries built
 * on them are covered. It is a guard against mistakes, not a sandbox: code that is written to
 * get around it can.
 *
 * @param {() => HostPattern[]} getAllowedHosts
 * @param {string} pluginName
 */
function installNetworkGuard(getAllowedHosts, pluginName) {
  const originalConnect = net.Socket.prototype.connect
  const guardedConnect = function connect(...args) {
    const target = getConnectTarget(args)
    let error = null
    if ('path' in target) {
      error = networkError(`Plugin "${pluginName}" cannot connect to the local socket "${target.path}"`)
    } else if (!isHostAllowed(getAllowedHosts(), target.host, target.port)) {
      error = networkError(`Plugin "${pluginName}" cannot connect to ${target.host}:${target.port}. Add the host to "permissions.network" in manifest.json.`)
    }
    if (error) {
      // Fail the way a refused connection fails
      process.nextTick(() => this.destroy(error))
      return this
    }
    return ReflectApply(originalConnect, this, args)
  }
  Object.defineProperty(net.Socket.prototype, 'connect', { value: guardedConnect, writable: false, configurable: false, enumerable: false })

  const blocked = (what) =>
    function () {
      throw networkError(`Plugin "${pluginName}" cannot ${what}`)
    }
  Object.defineProperty(net.Server.prototype, 'listen', { value: blocked('listen on a port. Use routes in manifest.json for requests to the plugin.'), writable: false, configurable: false, enumerable: false })
  for (const method of ['bind', 'connect', 'send']) {
    Object.defineProperty(dgram.Socket.prototype, method, { value: blocked('use UDP'), writable: false, configurable: false, enumerable: false })
  }
}

/**
 * @param {*} value
 * @returns {*} a copy that is plain JSON, or undefined
 * @throws if the value cannot be converted to JSON
 */
function toJson(value) {
  if (value === undefined) return undefined
  const json = JSON.stringify(value)
  return json === undefined ? undefined : JSON.parse(json)
}

/**
 * @param {*} error
 * @returns {{ message: string, stack: string|null }}
 */
function serializeError(error) {
  if (error instanceof Error) return { message: error.message, stack: typeof error.stack === 'string' ? error.stack : null }
  return { message: String(error), stack: null }
}

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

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
 * Key-value storage like the server's (pluginApi.js createStorageApi): reads come from a copy here,
 * writes go to the server, which saves them and sends back the saved object.
 *
 * @param {() => Object} read
 * @param {(change: { key: string, value?: * }) => Promise<void>} write
 */
function createStorageApi(read, write) {
  return {
    get: (key) => {
      checkStorageKey(key)
      const storage = read()
      return Object.prototype.hasOwnProperty.call(storage, key) ? structuredClone(storage[key]) : undefined
    },
    getAll: () => structuredClone(read()),
    set: async (key, value) => {
      checkStorageKey(key)
      if (value === undefined) return write({ key })
      const jsonValue = toJson(value)
      if (jsonValue === undefined) throw new Error('value must be JSON (string, number, boolean, null, array or object)')
      return write({ key, value: jsonValue })
    },
    delete: async (key) => {
      checkStorageKey(key)
      return write({ key })
    }
  }
}

function startHost() {
  /** Set by the start message */
  let state = null
  /** @type {HostPattern[]} */
  let allowedHosts = []
  let pluginModule = null
  let nextCallId = 1
  /** @type {Map<number, { resolve: Function, reject: Function }>} */
  const pendingCalls = new Map()
  /** @type {Map<number, AbortController>} */
  const runningHooks = new Map()
  /** @type {Map<string, Set<{ handler: Function }>>} */
  const eventHandlers = new Map()

  const send = (message) => {
    if (process.connected) process.send(message)
  }

  /**
   * Ask the server for something the plugin API does not have in this process
   *
   * @param {string} method
   * @param {Object} [args]
   * @returns {Promise<*>}
   */
  const callServer = (method, args = {}) =>
    new Promise((resolve, reject) => {
      const id = nextCallId++
      pendingCalls.set(id, { resolve, reject })
      send({ type: 'api', id, method, args })
    })

  const log =
    (level) =>
    (...args) =>
      send({ type: 'log', level, message: util.format(...args) })
  const logger = { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') }

  /**
   * @param {string} userId
   * @param {Object} storage the user's storage when the hook started
   */
  const createUserStorageApi = (userId, storage) => {
    let snapshot = isPlainObject(storage) ? storage : {}
    return createStorageApi(
      () => snapshot,
      async (change) => {
        const result = await callServer('userStorage.write', { userId, ...change })
        snapshot = result.storage
      }
    )
  }

  const pluginStorage = createStorageApi(
    () => state.storage,
    async (change) => {
      const result = await callServer('storage.write', change)
      state.storage = result.storage
    }
  )

  const events = {
    on: (name, handler) => {
      if (!state.eventNames.includes(name)) throw new Error(`Unknown server event "${name}". Events: ${state.eventNames.join(', ')}`)
      if (typeof handler !== 'function') throw new Error('Event handler must be a function')
      if (!state.permissions.events.includes(name)) throw new Error(`The plugin cannot subscribe to "${name}": add it to "permissions.events" in manifest.json`)
      let handlers = eventHandlers.get(name)
      if (!handlers) {
        handlers = new Set()
        eventHandlers.set(name, handlers)
        send({ type: 'subscribe', name })
      }
      const entry = { handler }
      handlers.add(entry)
      return () => {
        if (!handlers.delete(entry) || handlers.size || eventHandlers.get(name) !== handlers) return
        eventHandlers.delete(name)
        send({ type: 'unsubscribe', name })
      }
    }
  }

  /**
   * The plugin API (version 1) passed to hooks, like the server's (pluginApi.js createPluginApiV1)
   * but without `internals`
   *
   * @param {Object} props hook specific properties from the server
   * @param {AbortSignal} signal
   */
  const createContext = (props, signal) => {
    const { userStorage, ...rest } = isPlainObject(props) ? props : {}
    const context = {
      apiVersion: 1,
      plugin: { ...state.plugin },
      log: logger,
      events: { names: state.eventNames, on: events.on },
      storage: pluginStorage,
      getConfig: () => structuredClone(state.config),
      libraryItems: {
        get: (id) => callServer('libraryItems.get', { id })
      },
      users: {
        get: (id) => callServer('users.get', { id }),
        getConfig: (userId) => callServer('users.getConfig', { userId }),
        listWithConfig: () => callServer('users.listWithConfig'),
        storage: async (userId) => {
          const result = await callServer('users.storage', { userId })
          return createUserStorageApi(userId, result.storage)
        }
      },
      ...rest,
      signal
    }
    if (isPlainObject(userStorage)) context.userStorage = createUserStorageApi(userStorage.userId, userStorage.storage)
    Object.defineProperty(context, 'internals', {
      enumerable: false,
      get() {
        throw new Error('context.internals is only available to plugins with the "fullAccess" permission, which run inside the server')
      }
    })
    return context
  }

  /**
   * @param {Object} message start message
   */
  const start = (message) => {
    state = {
      plugin: message.plugin,
      permissions: message.permissions,
      eventNames: message.eventNames,
      config: isPlainObject(message.config) ? message.config : {},
      storage: isPlainObject(message.storage) ? message.storage : {}
    }
    allowedHosts = (message.allowedHosts || []).map(parseHostPattern).filter(Boolean)
    installNetworkGuard(() => allowedHosts, message.plugin.name)
    try {
      pluginModule = require(Path.join(message.plugin.path, 'index.js'))
      const exportTypes = {}
      for (const name of message.hookNames) {
        exportTypes[name] = pluginModule === null || pluginModule === undefined ? 'undefined' : typeof pluginModule[name]
      }
      send({ type: 'loaded', exportTypes })
    } catch (error) {
      send({ type: 'loadFailed', error: serializeError(error) })
    }
  }

  /**
   * @param {{ id: number, hook: string, props: Object, args: any[] }} message
   */
  const runHook = (message) => {
    const controller = new AbortController()
    runningHooks.set(message.id, controller)
    Promise.resolve()
      .then(() => {
        const hook = pluginModule && pluginModule[message.hook]
        if (typeof hook !== 'function') throw new Error(`The plugin has no ${message.hook} hook`)
        return hook(createContext(message.props, controller.signal), ...(Array.isArray(message.args) ? message.args : []))
      })
      .then((value) => {
        let result
        try {
          result = { type: 'hookResult', id: message.id, ok: true, value: toJson(value) }
        } catch (error) {
          result = { type: 'hookResult', id: message.id, ok: false, error: { message: `${message.hook} returned a value that is not JSON: ${error.message}`, stack: null } }
        }
        send(result)
      })
      .catch((error) => send({ type: 'hookResult', id: message.id, ok: false, error: serializeError(error) }))
      .finally(() => runningHooks.delete(message.id))
  }

  /**
   * @param {{ name: string, payload: Object }} message
   */
  const dispatchEvent = (message) => {
    const handlers = eventHandlers.get(message.name)
    if (!handlers) return
    for (const { handler } of [...handlers]) {
      Promise.resolve()
        .then(() => handler(structuredClone(message.payload)))
        .catch((error) => logger.error(`Handler for "${message.name}" failed:`, error))
    }
  }

  process.on('message', (message) => {
    if (!isPlainObject(message)) return
    switch (message.type) {
      case 'start':
        if (!state) start(message)
        break
      case 'hook':
        runHook(message)
        break
      case 'abort': {
        const controller = runningHooks.get(message.id)
        if (controller) controller.abort(new Error(message.reason || 'The hook was stopped'))
        break
      }
      case 'event':
        dispatchEvent(message)
        break
      case 'apiResult': {
        const pending = pendingCalls.get(message.id)
        if (!pending) break
        pendingCalls.delete(message.id)
        if (message.ok) pending.resolve(message.value)
        else pending.reject(new Error(message.error || 'The server could not do this'))
        break
      }
      case 'config':
        state.config = isPlainObject(message.config) ? message.config : {}
        allowedHosts = (message.allowedHosts || []).map(parseHostPattern).filter(Boolean)
        break
      case 'ping':
        send({ type: 'pong' })
        break
      case 'exit':
        process.exit(0)
        break
    }
  })
  // The server stopped or crashed
  process.on('disconnect', () => process.exit(0))
  send({ type: 'ready' })
}

if (require.main === module) {
  startHost()
}

module.exports = { parseHostPattern, isHostAllowed, getConnectTarget, normalizeHost }
