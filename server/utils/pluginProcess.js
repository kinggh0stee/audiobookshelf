const Path = require('path')
const { fork } = require('child_process')
const { EventEmitter } = require('events')
const { readLines, LogLimiter } = require('./pluginOutput')

/** The script that runs a plugin in its own process */
const HOST_PATH = Path.join(__dirname, 'pluginHost.js')
const LOG_LEVELS = ['debug', 'info', 'warn', 'error']

// Messages between the server and the plugin process travel over a dedicated pipe with our own
// length-prefixed framing (4-byte big-endian length, then UTF-8 JSON), instead of Node's built-in
// IPC channel. A plugin can write raw bytes to any of its own file descriptors, and Node's IPC
// parser calls JSON.parse with no try/catch inside the channel read, so one malformed line there
// crashes the whole server. Our reader parses in a try/catch and treats any framing fault as a
// reason to kill just that one plugin process.
const MESSAGE_HEADER_BYTES = 4
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024
/** The server stops reading messages from a plugin while this many of its API calls are running */
const MAX_RUNNING_API_CALLS = 50
/** The process is killed when this much waits for it to read, because the server keeps it in memory */
const MAX_UNREAD_BYTES = 128 * 1024 * 1024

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
 * A reader for length-prefixed JSON messages. Feed it chunks; it calls onMessage for each whole
 * message and onError once on any framing fault (oversized or non-JSON), after which it stops.
 *
 * @param {(message: *) => void} onMessage
 * @param {(error: Error) => void} onError
 * @returns {(chunk: Buffer) => void}
 */
function createMessageReader(onMessage, onError) {
  const header = Buffer.alloc(MESSAGE_HEADER_BYTES)
  /** @type {Buffer|null} the message being read, null while its header is read */
  let body = null
  /** Bytes of the header or the message that are filled in */
  let filled = 0
  let broken = false

  const fail = (error) => {
    broken = true
    body = null
    onError(error)
  }

  return (chunk) => {
    let position = 0
    while (!broken && position < chunk.length) {
      const target = body || header
      const copied = chunk.copy(target, filled, position)
      position += copied
      filled += copied
      if (filled < target.length) return
      filled = 0

      if (!body) {
        const bodyLength = header.readUInt32BE(0)
        if (bodyLength < 1 || bodyLength > MAX_MESSAGE_BYTES) return fail(new Error(`message of ${bodyLength} bytes, the limit is ${MAX_MESSAGE_BYTES} bytes`))
        body = Buffer.allocUnsafe(bodyLength)
        continue
      }

      let message
      try {
        message = JSON.parse(body.toString('utf8'))
      } catch (error) {
        return fail(error)
      }
      body = null
      onMessage(message)
    }
  }
}

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/** The plugin process failed to start, exited or stopped answering */
class PluginProcessError extends Error {}

/** A hook threw an error in the plugin process */
class PluginHookError extends Error {
  /**
   * @param {string} message
   * @param {string|null} remoteStack stack trace in the plugin process
   */
  constructor(message, remoteStack) {
    super(message)
    this.remoteStack = remoteStack
  }
}

/**
 * @typedef PluginProcessOptions
 * @property {string} name plugin name, for messages
 * @property {string[]} execArgv Node options for the process, e.g. permission model flags
 * @property {Object<string, string>} env environment variables of the process. Nothing else is passed on from the server.
 * @property {string} cwd
 * @property {(level: 'debug'|'info'|'warn'|'error', message: string, source?: 'server') => void} log writes a message from the plugin to the server log. source "server": a message about the process, not from the plugin.
 * @property {(method: string, args: Object) => Promise<*>} onApiCall the plugin API asks the server for something. Throw to send an error back.
 * @property {(name: string) => void} onSubscribe the plugin subscribed to a server event
 * @property {(name: string) => void} onUnsubscribe
 * @property {{ windowMs?: number, maxLines?: number, maxCharacters?: number }} [logLimits] see LogLimiter
 * @property {number} pingIntervalMs
 * @property {number} unresponsiveTimeoutMs the process is killed when it has not answered a ping for this long
 */

/**
 * A plugin running in its own Node.js process (see pluginHost.js).
 * Emits "exit" with { code, signal, expected } when the process exits.
 */
class PluginProcess extends EventEmitter {
  /** @param {PluginProcessOptions} options */
  constructor(options) {
    super()
    this.options = options
    /** @type {import('child_process').ChildProcess|null} */
    this.child = null
    this.exited = false
    /** True once stop() was called: the exit is expected */
    this.stopping = false
    this.nextHookId = 1
    /** @type {Map<number, { resolve: Function, reject: Function }>} */
    this.pendingHooks = new Map()
    /** @type {{ resolve: Function, reject: Function }|null} waits for the "ready" and "loaded" messages */
    this.startWaiter = null
    this.heartbeatTimer = null
    this.lastPongAt = 0
    /** Why the process was killed, for the exit message */
    this.killReason = null
    this.runningApiCalls = 0
    /** Everything the plugin can make the server log goes through this */
    this.pluginLog = new LogLimiter(options.log, options.logLimits)
  }

  /** @returns {number|null} */
  get pid() {
    return this.child?.pid ?? null
  }

  /**
   * Start the process and load the plugin's index.js in it
   *
   * @param {Object} startMessage plugin info, permissions, config and storage for the plugin API
   * @param {number} timeoutMs
   * @returns {Promise<Object<string, string>>} typeof each hook in startMessage.hookNames, as exported by index.js
   * @throws {PluginProcessError}
   */
  async start(startMessage, timeoutMs) {
    const { execArgv, env, cwd } = this.options
    const waitFor = (type) =>
      new Promise((resolve, reject) => {
        this.startWaiter = { type, resolve, reject }
      })
    let timer = null
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new PluginProcessError(`The plugin process did not start within ${timeoutMs / 1000} seconds`)), timeoutMs)
    })

    try {
      const ready = waitFor('ready')
      // fork needs the ipc slot (fd 3), but the plugin host closes that channel at startup so raw
      // bytes written to it cannot crash the server. fd 4 is a dedicated pipe for our framed messages
      // (see frameMessage); stdout/stderr stay for the plugin's logs. It is "overlapped" because the plugin
      // host opens it with net.Socket, which hangs on Windows with a normal pipe. Elsewhere it is the same as "pipe".
      this.child = fork(HOST_PATH, [], { execArgv, env, cwd, stdio: ['ignore', 'pipe', 'pipe', 'ipc', 'overlapped'] })
      this.channel = this.child.stdio[4]
      const readMessages = createMessageReader(
        (message) => this.handleMessage(message),
        (error) => {
          this.options.log('error', `Plugin process sent a malformed message: ${error.message}`, 'server')
          this.kill('it sent a malformed message')
        }
      )
      this.channel.on('data', readMessages)
      this.channel.on('error', (error) => this.options.log('error', `Plugin message channel error: ${error.message}`, 'server'))
      this.child.on('error', (error) => this.options.log('error', `Plugin process error: ${error.message}`, 'server'))
      this.child.on('exit', (code, signal) => this.handleExit(code, signal))
      this.forwardOutput(this.child.stdout, 'info')
      this.forwardOutput(this.child.stderr, 'warn')

      await Promise.race([ready, timeout])
      const loaded = waitFor('loaded')
      this.send({ type: 'start', ...startMessage })
      const exportTypes = await Promise.race([loaded, timeout])

      this.lastPongAt = Date.now()
      this.heartbeatTimer = setInterval(() => this.checkHeartbeat(), this.options.pingIntervalMs)
      this.heartbeatTimer.unref()
      return exportTypes
    } catch (error) {
      // The caller handles the failure: the exit is expected
      this.stopping = true
      this.kill(null)
      throw error instanceof PluginProcessError ? error : new PluginProcessError(error.message)
    } finally {
      clearTimeout(timer)
      this.startWaiter = null
    }
  }

  /**
   * Write each line the process prints to the server log
   *
   * @param {import('stream').Readable} stream
   * @param {'info'|'warn'} level
   */
  forwardOutput(stream, level) {
    readLines(stream, (line) => this.pluginLog.write(level, line))
  }

  /**
   * Ping the process, or kill it when it has not answered for too long,
   * e.g. stuck in a loop that never gives back the event loop
   */
  checkHeartbeat() {
    if (this.exited) return
    // Its answers wait behind API calls that the server has not finished
    if (this.channel.isPaused()) this.lastPongAt = Date.now()
    const silentMs = Date.now() - this.lastPongAt
    if (silentMs > this.options.unresponsiveTimeoutMs) {
      this.kill(`it did not respond for ${Math.round(silentMs / 1000)} seconds`)
      return
    }
    this.send({ type: 'ping' })
  }

  /**
   * @param {Object} message
   * @returns {boolean} false if the process is not running
   */
  send(message) {
    if (!this.child || this.exited || !this.channel || this.channel.destroyed || !this.channel.writable) return false
    try {
      this.channel.write(frameMessage(message))
      if (this.channel.writableLength > MAX_UNREAD_BYTES) {
        this.kill('it did not read the messages from the server')
        return false
      }
      return true
    } catch (error) {
      this.options.log('error', `Failed to send "${message.type}" to the plugin process: ${error.message}`, 'server')
      return false
    }
  }

  /**
   * Handle a message from the plugin process. Messages come from plugin code, so everything is checked.
   *
   * @param {*} message
   */
  handleMessage(message) {
    if (!isPlainObject(message) || typeof message.type !== 'string') return
    switch (message.type) {
      case 'ready':
      case 'loaded':
      case 'loadFailed': {
        const waiter = this.startWaiter
        if (!waiter) return
        if (message.type === 'loadFailed') {
          const error = isPlainObject(message.error) ? message.error : {}
          waiter.reject(new PluginProcessError(String(error.message || 'Failed to load the plugin')))
        } else if (message.type === waiter.type) {
          waiter.resolve(isPlainObject(message.exportTypes) ? message.exportTypes : {})
        }
        return
      }
      case 'hookResult': {
        const pending = this.pendingHooks.get(message.id)
        if (!pending) return
        this.pendingHooks.delete(message.id)
        if (message.ok === true) {
          pending.resolve(message.value)
        } else {
          const error = isPlainObject(message.error) ? message.error : {}
          pending.reject(new PluginHookError(String(error.message || 'The hook failed'), typeof error.stack === 'string' ? error.stack : null))
        }
        return
      }
      case 'api': {
        if (!Number.isSafeInteger(message.id) || typeof message.method !== 'string') return
        const args = isPlainObject(message.args) ? message.args : {}
        // A plugin that calls the API faster than the server can answer has to wait
        this.runningApiCalls++
        if (this.runningApiCalls >= MAX_RUNNING_API_CALLS) this.channel.pause()
        Promise.resolve()
          .then(() => this.options.onApiCall(message.method, args))
          .then(
            (value) => this.send({ type: 'apiResult', id: message.id, ok: true, value }),
            (error) => this.send({ type: 'apiResult', id: message.id, ok: false, error: String(error?.message || error) })
          )
          .finally(() => {
            this.runningApiCalls--
            if (this.runningApiCalls < MAX_RUNNING_API_CALLS && this.channel.isPaused()) this.channel.resume()
          })
        return
      }
      case 'subscribe':
      case 'unsubscribe':
        if (typeof message.name !== 'string') return
        if (message.type === 'subscribe') this.options.onSubscribe(message.name)
        else this.options.onUnsubscribe(message.name)
        return
      case 'log':
        if (LOG_LEVELS.includes(message.level) && typeof message.message === 'string') {
          this.pluginLog.write(message.level, message.message)
        }
        return
      case 'pong':
        this.lastPongAt = Date.now()
        return
    }
  }

  /**
   * Call a hook in the plugin process
   *
   * @param {string} hook
   * @param {Object} props hook specific properties of the plugin API, plain JSON
   * @param {any[]} args plain JSON
   * @param {AbortSignal} [signal] aborting it aborts context.signal in the plugin process
   * @returns {Promise<*>} what the hook returned
   * @throws {PluginHookError|PluginProcessError}
   */
  callHook(hook, props, args, signal) {
    return new Promise((resolve, reject) => {
      const id = this.nextHookId++
      this.pendingHooks.set(id, { resolve, reject })
      if (!this.send({ type: 'hook', id, hook, props, args })) {
        this.pendingHooks.delete(id)
        reject(new PluginProcessError('The plugin process is not running'))
        return
      }
      signal?.addEventListener(
        'abort',
        () => {
          if (this.pendingHooks.has(id)) this.send({ type: 'abort', id, reason: String(signal.reason?.message || 'The hook was stopped') })
        },
        { once: true }
      )
    })
  }

  /**
   * @param {number|null} code
   * @param {string|null} signal
   */
  handleExit(code, signal) {
    this.exited = true
    clearInterval(this.heartbeatTimer)
    this.pluginLog.endWindow()
    const reason = this.killReason ? `The plugin process was stopped because ${this.killReason}` : `The plugin process exited${signal ? ` with signal ${signal}` : ` with code ${code}`}`
    const error = new PluginProcessError(reason)
    if (this.startWaiter) this.startWaiter.reject(error)
    for (const pending of this.pendingHooks.values()) pending.reject(error)
    this.pendingHooks.clear()
    this.emit('exit', { code, signal, expected: this.stopping, reason })
  }

  /**
   * Kill the process now
   *
   * @param {string|null} reason why, for the exit message. null when it was not running properly.
   */
  kill(reason) {
    if (!this.child || this.exited) return
    if (reason) this.killReason = reason
    this.child.kill('SIGKILL')
  }

  /**
   * Ask the process to exit, and kill it if it has not after timeoutMs
   *
   * @param {number} [timeoutMs]
   * @returns {Promise<void>} resolves once the process exited
   */
  async stop(timeoutMs = 2000) {
    this.stopping = true
    clearInterval(this.heartbeatTimer)
    if (!this.child || this.exited) return
    const exited = new Promise((resolve) => this.once('exit', resolve))
    if (!this.send({ type: 'exit' })) this.kill(null)
    const timer = setTimeout(() => this.kill(null), timeoutMs)
    await exited
    clearTimeout(timer)
  }
}

module.exports = { PluginProcess, PluginProcessError, PluginHookError, HOST_PATH, createMessageReader, MAX_RUNNING_API_CALLS }
