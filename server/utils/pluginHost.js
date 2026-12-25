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

// Node marks a genuinely pre-normalized [options, callback] argument array (passed by net.connect
// and the http/https agents) with this internal symbol. Without the symbol, net.Socket.connect
// treats the array itself as the options object, reading host/port/path from the array's own
// properties. The guard must look where net actually looks: otherwise a plugin can pass an array
// that carries an allowed host as its element [0] while net dials a different host set as the
// array's own property (see getConnectOptions).
const NORMALIZED_ARGS_SYMBOL = (() => {
  try {
    return Object.getOwnPropertySymbols(net._normalizeArgs([])).find((symbol) => symbol.description === 'normalizedArgs') || null
  } catch {
    return null
  }
})()
const CONNECT_OPTION_KEYS = ['host', 'port', 'path', 'fd', 'handle', 'localAddress', 'localPort']
// Fields that decide where a connection goes (or that skip the host check). The guard reads each once
// into a primitive and forces it as an own data property on the snapshot it passes to net, so a getter
// or a polluted prototype cannot show one value to the guard and another to net.
const DESTINATION_KEYS = ['host', 'port', 'path', 'fd', 'handle', 'lookup']

/**
 * Stop plugin code from signalling the server (parent) process. Node's permission model does not
 * restrict signals, so without this a plugin could run `process.kill(process.ppid, 'SIGUSR1')` or
 * `process._debugProcess(process.ppid)` to open an unauthenticated inspector on the server, then
 * run code inside it, or `process.kill(process.ppid, 'SIGKILL')` to stop the server. These are
 * replaced before any plugin code is required, with throwing stubs the plugin cannot overwrite or
 * get back (`process.binding` and native addons are denied under the permission model).
 */
function hardenProcessSignals() {
  for (const name of ['kill', '_kill', '_debugProcess', '_debugEnd']) {
    const blockedSignalMethod = function () {
      throw new Error(`Plugin cannot call process.${name}`)
    }
    try {
      Object.defineProperty(process, name, { value: blockedSignalMethod, writable: false, configurable: false, enumerable: false })
    } catch {
      // Already non-configurable on this Node.js build: leave it as is
    }
  }
}

// Messages to and from the server travel over a pipe (fd 3) with length-prefixed framing instead of
// Node's IPC channel, so that raw bytes a plugin might write to a file descriptor cannot crash the
// server's message parser. Must match pluginProcess.js.
const MESSAGE_HEADER_BYTES = 4
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024

/**
 * @param {Object} message
 * @returns {Buffer}
 */
function frameMessage(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.allocUnsafe(MESSAGE_HEADER_BYTES)
  header.writeUInt32BE(body.length, 0)
  return Buffer.concat([header, body])
}

/**
 * @param {(message: *) => void} onMessage
 * @param {(error: Error) => void} onError called once on any framing fault, after which it stops
 * @returns {(chunk: Buffer) => void}
 */
function createMessageReader(onMessage, onError) {
  let buffer = Buffer.alloc(0)
  let bodyLength = -1
  let broken = false
  return (chunk) => {
    if (broken) return
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
    while (true) {
      if (bodyLength < 0) {
        if (buffer.length < MESSAGE_HEADER_BYTES) return
        bodyLength = buffer.readUInt32BE(0)
        buffer = buffer.subarray(MESSAGE_HEADER_BYTES)
        if (bodyLength > MAX_MESSAGE_BYTES) {
          broken = true
          onError(new Error(`message of ${bodyLength} bytes exceeds the ${MAX_MESSAGE_BYTES} byte limit`))
          return
        }
      }
      if (buffer.length < bodyLength) return
      const body = buffer.subarray(0, bodyLength)
      buffer = buffer.subarray(bodyLength)
      bodyLength = -1
      let message
      try {
        message = JSON.parse(body.toString('utf8'))
      } catch (error) {
        broken = true
        onError(error)
        return
      }
      onMessage(message)
    }
  }
}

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
 * The options value net.Socket.prototype.connect will actually use, from the arguments of connect.
 * net.connect and the http/https agents pass a pre-normalized [options, callback] array, marked with
 * NORMALIZED_ARGS_SYMBOL; only then is element [0] the options. Any other array is used by net as the
 * options object itself, so it is returned as is (its own host/port/path are read in getConnectTarget).
 *
 * @param {any[]} args
 * @returns {*}
 */
function getConnectOptions(args) {
  const first = args[0]
  if (!Array.isArray(first)) return first
  const preNormalized = NORMALIZED_ARGS_SYMBOL ? first[NORMALIZED_ARGS_SYMBOL] : !CONNECT_OPTION_KEYS.some((key) => Object.prototype.hasOwnProperty.call(first, key))
  return preNormalized ? first[0] : first
}

/**
 * The connect listener net.Socket.prototype.connect would use, so it survives rebuilding the call
 * from a snapshot. For a pre-normalized [options, callback] array it is element 1; otherwise the last
 * argument when it is a function.
 *
 * @param {any[]} args
 * @returns {Function|undefined}
 */
function getConnectCallback(args) {
  const first = args[0]
  const preNormalized = Array.isArray(first) && (NORMALIZED_ARGS_SYMBOL ? first[NORMALIZED_ARGS_SYMBOL] : !CONNECT_OPTION_KEYS.some((key) => Object.prototype.hasOwnProperty.call(first, key)))
  if (preNormalized) return typeof first[1] === 'function' ? first[1] : undefined
  const last = args[args.length - 1]
  return typeof last === 'function' ? last : undefined
}

/**
 * Where a net.Socket connect call goes, from the arguments of socket.connect
 *
 * @param {any[]} args
 * @returns {{ path: string } | { host: string, port: number }}
 */
function getConnectTarget(args) {
  const options = getConnectOptions(args)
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
 * listening on ports and UDP. Node's permission model can only allow or block all network access, so this checks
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
    const allowedHosts = getAllowedHosts()
    // A plugin allowed every host ("*") is trusted broadly, so these escape hatches are only blocked otherwise.
    const anyHostAllowed = allowedHosts.some((pattern) => pattern.anyHost && pattern.port === null)
    const rawOptions = getConnectOptions(args)
    const callback = getConnectCallback(args)
    let error = null
    let target = null
    // What is finally passed to net. Built from a one-time snapshot so net cannot re-read a getter.
    let callArgs = args

    if (rawOptions !== null && typeof rawOptions === 'object') {
      // One read of each destination field (a getter fires at most once)
      const host = rawOptions.host
      const port = rawOptions.port
      const path = rawOptions.path
      const lookup = rawOptions.lookup
      const fd = rawOptions.fd
      const handle = rawOptions.handle

      // A custom DNS lookup can resolve an allowed name to any address; an fd or handle skips the host check.
      if (!anyHostAllowed && typeof lookup === 'function') error = networkError(`Plugin "${pluginName}" cannot connect with a custom DNS lookup`)
      else if (!anyHostAllowed && fd !== undefined && fd !== null) error = networkError(`Plugin "${pluginName}" cannot connect using a file descriptor`)
      else if (!anyHostAllowed && handle !== undefined && handle !== null) error = networkError(`Plugin "${pluginName}" cannot connect using an existing handle`)

      // Copy the other options once, then set every destination field as an own primitive, so neither a
      // getter nor a polluted prototype can change what net reads when it dials.
      const safeOptions = {}
      for (const key of Object.keys(rawOptions)) {
        if (!DESTINATION_KEYS.includes(key)) safeOptions[key] = rawOptions[key]
      }
      safeOptions.lookup = anyHostAllowed && typeof lookup === 'function' ? lookup : undefined
      safeOptions.fd = anyHostAllowed ? fd : undefined
      safeOptions.handle = anyHostAllowed ? handle : undefined
      if (path !== undefined && path !== null) {
        safeOptions.path = String(path)
        safeOptions.host = undefined
        safeOptions.port = undefined
        target = { path: safeOptions.path }
      } else {
        safeOptions.path = undefined
        safeOptions.host = host ? String(host) : 'localhost'
        safeOptions.port = Number(port)
        target = { host: safeOptions.host, port: safeOptions.port }
      }
      callArgs = callback ? [safeOptions, callback] : [safeOptions]
    } else if (typeof rawOptions === 'string' && !/^\d+$/.test(rawOptions)) {
      target = { path: rawOptions }
    } else {
      const host = typeof args[1] === 'string' && args[1] ? args[1] : 'localhost'
      const port = Number(rawOptions)
      target = { host, port }
      callArgs = callback ? [port, host, callback] : [port, host]
    }

    if (!error) {
      if ('path' in target) {
        error = networkError(`Plugin "${pluginName}" cannot connect to the local socket "${target.path}"`)
      } else if (!isHostAllowed(allowedHosts, target.host, target.port)) {
        error = networkError(`Plugin "${pluginName}" cannot connect to ${target.host}:${target.port}. Add the host to "permissions.network" in manifest.json.`)
      }
    }
    if (error) {
      // Fail the way a refused connection fails
      process.nextTick(() => this.destroy(error))
      return this
    }
    return ReflectApply(originalConnect, this, callArgs)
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
 * @param {Object} backend
 * @param {() => Object} backend.read
 * @param {(change: { key: string, value?: * }) => Promise<void>} backend.write
 * @param {(fn: () => Promise<void>) => Promise<void>} backend.enqueue runs fn after the earlier writes to the same storage
 * @param {() => Promise<void>} [backend.refresh] gets the stored values again, when "read" can be behind
 */
function createStorageApi({ read, write, enqueue, refresh }) {
  return {
    get: (key) => {
      checkStorageKey(key)
      const storage = read()
      return Object.prototype.hasOwnProperty.call(storage, key) ? structuredClone(storage[key]) : undefined
    },
    getAll: () => structuredClone(read()),
    set: async (key, value) => {
      checkStorageKey(key)
      if (value === undefined) return enqueue(() => write({ key }))
      const jsonValue = toJson(value)
      if (jsonValue === undefined) throw new Error('value must be JSON (string, number, boolean, null, array or object)')
      return enqueue(() => write({ key, value: jsonValue }))
    },
    update: async (key, fn) => {
      checkStorageKey(key)
      if (typeof fn !== 'function') throw new Error('update needs a function that returns the new value')
      return enqueue(async () => {
        if (refresh) await refresh()
        const storage = read()
        const value = fn(Object.prototype.hasOwnProperty.call(storage, key) ? structuredClone(storage[key]) : undefined)
        if (value === undefined) return write({ key })
        if (typeof value?.then === 'function') throw new Error('The function for update cannot be async: get what it needs first')
        const jsonValue = toJson(value)
        if (jsonValue === undefined) throw new Error('value must be JSON (string, number, boolean, null, array or object)')
        return write({ key, value: jsonValue })
      })
    },
    delete: async (key) => {
      checkStorageKey(key)
      return enqueue(() => write({ key }))
    }
  }
}

/**
 * @returns {(key: string, fn: () => Promise<void>) => Promise<void>} runs functions with the same key one after another
 */
function createQueues() {
  /** @type {Map<string, Promise<void>>} */
  const queues = new Map()
  return (key, fn) => {
    const result = (queues.get(key) || Promise.resolve()).then(fn)
    const settled = result.catch(() => {})
    queues.set(key, settled)
    settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    return result
  }
}

function startHost() {
  // Block signals to the server process before any plugin code can run (see hardenProcessSignals)
  hardenProcessSignals()

  // Close the ipc channel fork gives us (fd 3): we never use it, and Node's ipc parser would crash
  // the server if a plugin wrote raw bytes to it. Messages go over the framed pipe on fd 4 instead.
  try {
    if (process.channel) process.disconnect()
  } catch {
    // No ipc channel (should not happen under fork): nothing to close
  }
  const channel = new net.Socket({ fd: 4, readable: true, writable: true })
  const onServerGone = () => process.exit(0)
  channel.on('error', onServerGone)
  channel.on('close', onServerGone)
  channel.on('end', onServerGone)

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
  const enqueueWrite = createQueues()

  const send = (message) => {
    if (channel.destroyed || !channel.writable) return
    try {
      channel.write(frameMessage(message))
    } catch {
      // The server is gone; the close handler ends the process
    }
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
    return createStorageApi({
      read: () => snapshot,
      write: async (change) => {
        const result = await callServer('userStorage.write', { userId, ...change })
        snapshot = result.storage
      },
      enqueue: (fn) => enqueueWrite(`user:${userId}`, fn),
      // Another hook can have changed the user's storage since this one started
      refresh: async () => {
        const result = await callServer('users.storage', { userId })
        snapshot = result.storage
      }
    })
  }

  const pluginStorage = createStorageApi({
    read: () => state.storage,
    write: async (change) => {
      const result = await callServer('storage.write', change)
      state.storage = result.storage
    },
    enqueue: (fn) => enqueueWrite('plugin', fn)
  })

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
        get: async (id, options) => {
          if (options !== undefined && !isPlainObject(options)) throw new Error('The options of libraryItems.get must be an object, like { userId: context.user.id }')
          // undefined is left out of JSON, and without a userId the server does not check what a user can access
          return callServer('libraryItems.get', options && 'userId' in options ? { id, userId: options.userId ?? null } : { id })
        }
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

  /** @param {Object} message start message */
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

  /** @param {{ id: number, hook: string, props: Object, args: any[] }} message */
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

  /** @param {{ name: string, payload: Object }} message */
  const dispatchEvent = (message) => {
    const handlers = eventHandlers.get(message.name)
    if (!handlers) return
    for (const { handler } of [...handlers]) {
      Promise.resolve()
        .then(() => handler(structuredClone(message.payload)))
        .catch((error) => logger.error(`Handler for "${message.name}" failed:`, error))
    }
  }

  const handleServerMessage = (message) => {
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
  }

  channel.on('data', createMessageReader(handleServerMessage, () => process.exit(1)))
  send({ type: 'ready' })
}

if (require.main === module) {
  startHost()
}

module.exports = { parseHostPattern, isHostAllowed, getConnectTarget, normalizeHost }
