const Path = require('path')
const { setImmediate } = require('timers')
const fs = require('../../libs/fsExtra')
const Logger = require('../../Logger')
const Database = require('../../Database')
const SocketAuthority = require('../../SocketAuthority')
const ServerEvents = require('../../ServerEvents')
const TaskManager = require('../TaskManager')
const ShareManager = require('../ShareManager')
const RssFeedManager = require('../RssFeedManager')
const { PANEL_EXTENSION_TARGETS } = require('../../utils/pluginManifest')
const { clearRequireCache } = require('../../utils/pluginFiles')
const { createPluginApiV1, createUserStorageApi } = require('../../utils/pluginApi')
const { PluginProcess, HOST_PATH } = require('../../utils/pluginProcess')
const { HOOK_NAMES, CRASH_WINDOW_MS, DATA_FOLDER_NAME, isPlainObject, realpathOrResolve, formatDuration } = require('./shared')

/**
 * @typedef {import('../PluginManager').PluginManifest} PluginManifest
 * @typedef {import('../PluginManager').PluginModule} PluginModule
 * @typedef {import('../PluginManager').PluginContext} PluginContext
 * @typedef {import('../PluginManager').PluginEntry} PluginEntry
 */

/** Running plugins: inside the server or in their own process, their context and server events. The methods are added to PluginManager. */
class PluginManagerProcess {
  /**
   * @param {PluginEntry} plugin
   * @returns {boolean} the plugin runs in its own process. Plugins with the "fullAccess" permission,
   * and plugins written for API version 0, run inside the server process.
   */
  runsInOwnProcess(plugin) {
    return plugin.manifest.apiVersion >= 1 && !plugin.manifest.permissions.fullAccess
  }

  /**
   * @param {PluginEntry} plugin
   * @returns {string} the plugin's data folder: {plugins folder}/.data/{plugin id}
   */
  getDataPath(plugin) {
    return Path.join(this.pluginsPath, DATA_FOLDER_NAME, plugin.manifest.id)
  }

  /** @returns {string|null} the Node.js flag that turns on the permission model, null when this Node.js has none */
  getPermissionFlag() {
    // A packaged server (pkg) cannot pass Node.js options to the processes it starts
    if (process.pkg) return null
    return ['--permission', '--experimental-permission'].find((flag) => process.allowedNodeEnvironmentFlags.has(flag)) || null
  }

  /**
   * Load the plugin code in the server process
   *
   * @param {PluginEntry} plugin
   * @returns {Promise<Object<string, string>>} typeof each hook exported by index.js
   */
  async loadInServer(plugin) {
    if (plugin.manifest.apiVersion >= 1) await this.prepareDataFolder(plugin)
    clearRequireCache(await this.getFolderPaths(plugin))
    /** @type {PluginModule} */
    const pluginModule = require(Path.join(plugin.path, 'index.js'))
    plugin.module = pluginModule
    return Object.fromEntries(HOOK_NAMES.map((hook) => [hook, pluginModule === null || pluginModule === undefined ? 'undefined' : typeof pluginModule[hook]]))
  }

  /**
   * Create the plugin's data folder, and empty its temporary folder
   *
   * @param {PluginEntry} plugin
   * @returns {Promise<{ dataPath: string, tmpPath: string }>}
   */
  async prepareDataFolder(plugin) {
    const dataPath = this.getDataPath(plugin)
    const tmpPath = Path.join(dataPath, 'tmp')
    await fs.ensureDir(dataPath)
    await fs.emptyDir(tmpPath)
    return { dataPath, tmpPath }
  }

  /**
   * Start a process for the plugin and load the plugin code in it.
   * With Node's permission model, the process can only read the plugin folder and its data folder,
   * only write its data folder, and cannot start processes, worker threads or native addons.
   *
   * @param {PluginEntry} plugin
   * @returns {Promise<Object<string, string>>} typeof each hook exported by index.js
   */
  async loadInOwnProcess(plugin) {
    const { manifest } = plugin
    const { dataPath, tmpPath } = await this.prepareDataFolder(plugin)
    const [hostRealPath, pluginRealPath, dataRealPath] = await Promise.all([HOST_PATH, plugin.path, dataPath].map(realpathOrResolve))
    const readPaths = [...new Set([HOST_PATH, hostRealPath, plugin.path, pluginRealPath, dataPath, dataRealPath])]
    const writePaths = [...new Set([dataPath, dataRealPath])]

    const execArgv = []
    if (!process.pkg) execArgv.push(`--max-old-space-size=${this.processMemoryMb}`)
    const permissionFlag = this.getPermissionFlag()
    if (permissionFlag) {
      execArgv.push(permissionFlag, ...readPaths.map((path) => `--allow-fs-read=${path}`), ...writePaths.map((path) => `--allow-fs-write=${path}`))
      // From Node.js 25 the permission model blocks all network access unless --allow-net is given.
      // It allows all hosts or none, so the network guard in pluginHost.js still limits where the plugin connects.
      if (manifest.permissions.network.length && process.allowedNodeEnvironmentFlags.has('--allow-net')) execArgv.push('--allow-net')
    }

    // Nothing else from the server's environment, which can have secrets
    const env = { NODE_ENV: process.env.NODE_ENV || 'production', HOME: dataPath, TMPDIR: tmpPath, TMP: tmpPath, TEMP: tmpPath }
    for (const name of ['TZ', 'LANG', 'LC_ALL']) {
      if (process.env[name]) env[name] = process.env[name]
    }
    if (process.platform === 'win32') {
      for (const name of ['SystemRoot', 'windir', 'SystemDrive']) {
        if (process.env[name]) env[name] = process.env[name]
      }
      env.USERPROFILE = dataPath
      // Node.js copies these from the server's environment when they are missing, so set them all
      const homeDrive = Path.parse(dataPath).root.replace(/[\\/]+$/, '')
      Object.assign(env, { HOMEDRIVE: homeDrive, HOMEPATH: dataPath.slice(homeDrive.length), PATH: '', USERNAME: '', USERDOMAIN: '', LOGONSERVER: '' })
    }
    if (process.pkg) {
      for (const [name, value] of Object.entries(process.env)) {
        if (name.startsWith('PKG_')) env[name] = value
      }
    }

    /** @type {Map<string, () => void>} */
    const eventSubscriptions = new Map()
    const pluginProcess = new PluginProcess({
      name: manifest.name,
      execArgv,
      env,
      cwd: dataPath,
      pingIntervalMs: this.pingIntervalMs,
      unresponsiveTimeoutMs: this.unresponsiveTimeoutMs,
      log: (level, message, source) => {
        if (source === 'server') this.logPlugin(plugin, level, `Plugin "${manifest.name}": ${message}`)
        else this.logFromPlugin(plugin, level, [message])
      },
      onApiCall: (method, args) => {
        if (plugin.process !== pluginProcess) throw new Error('The plugin is not running')
        return this.handleProcessApiCall(plugin, method, args)
      },
      onSubscribe: (name) => {
        if (plugin.process !== pluginProcess || eventSubscriptions.has(name)) return
        if (!manifest.permissions.events.includes(name)) {
          this.logPlugin(plugin, 'warn', `Plugin "${manifest.name}" tried to subscribe to "${name}" without the permission`)
          return
        }
        try {
          eventSubscriptions.set(
            name,
            this.subscribe(plugin, name, (payload) => pluginProcess.send({ type: 'event', name, payload }))
          )
        } catch (error) {
          this.logPlugin(plugin, 'warn', `Plugin "${manifest.name}" cannot subscribe to "${name}": ${error.message}`)
        }
      },
      onUnsubscribe: (name) => {
        const unsubscribe = eventSubscriptions.get(name)
        eventSubscriptions.delete(name)
        if (unsubscribe) unsubscribe()
      }
    })
    plugin.process = pluginProcess
    pluginProcess.on('exit', (exit) => this.handleProcessExit(plugin, pluginProcess, exit))

    return pluginProcess.start(
      {
        plugin: { id: manifest.id, name: manifest.name, version: manifest.version, path: plugin.path, isDev: plugin.isDev, dataPath },
        hookNames: HOOK_NAMES,
        permissions: manifest.permissions,
        eventNames: ServerEvents.eventNames,
        config: isPlainObject(plugin.instance?.config) ? plugin.instance.config : {},
        storage: isPlainObject(plugin.instance?.extraData) ? plugin.instance.extraData : {},
        allowedHosts: this.getAllowedHosts(plugin)
      },
      this.initTimeoutMs
    )
  }

  /**
   * Hosts a plugin process can connect to: the hosts in "permissions.network",
   * and the hosts of the URLs saved in the config fields it names
   *
   * @param {PluginEntry} plugin
   * @returns {string[]}
   */
  getAllowedHosts(plugin) {
    const config = isPlainObject(plugin.instance?.config) ? plugin.instance.config : {}
    const hosts = []
    for (const entry of plugin.manifest.permissions.network) {
      if (typeof entry === 'string') {
        hosts.push(entry)
        continue
      }
      const value = config[entry.configField]
      if (typeof value !== 'string' || !value.trim()) continue
      try {
        const url = new URL(value.trim())
        if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || !url.hostname) continue
        // A setting names one host. "http://*" would otherwise allow every host.
        if (url.hostname.includes('*')) continue
        const port = url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80')
        hosts.push(`${url.hostname}:${port}`)
      } catch {
        // Not a URL: no host
      }
    }
    return hosts
  }

  /**
   * Handle the exit of a plugin process that was not stopped by the server:
   * a crash, process.exit() in plugin code, or a kill because it stopped responding.
   * The plugin is restarted after a delay, unless it crashed too often.
   *
   * @param {PluginEntry} plugin
   * @param {PluginProcess} pluginProcess
   * @param {{ expected: boolean, reason: string }} exit
   */
  handleProcessExit(plugin, pluginProcess, { expected, reason }) {
    // While starting, start() fails with the same error
    if (expected || plugin.process !== pluginProcess || plugin.status !== 'running') return

    const now = Date.now()
    plugin.crashTimes = plugin.crashTimes.filter((time) => now - time < CRASH_WINDOW_MS)
    plugin.crashTimes.push(now)
    const delay = this.restartDelaysMs[plugin.crashTimes.length - 1]
    if (delay === undefined) {
      plugin.status = 'failed'
      plugin.error = `${reason}. It crashed ${plugin.crashTimes.length} times in ${formatDuration(CRASH_WINDOW_MS)}, so it was not restarted. Reload it to try again.`
    } else {
      plugin.status = 'restarting'
      plugin.error = `${reason}. Restarting in ${formatDuration(delay)}.`
    }
    this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}": ${plugin.error}`)
    // Clears the restart timer, so it is set after
    this.cleanUp(plugin).catch((error) => this.logPlugin(plugin, 'error', `Failed to clean up plugin "${plugin.manifest.name}"`, error))
    this.notifyPluginsChanged()
    if (delay === undefined) return

    const timer = setTimeout(() => {
      this.runExclusive(async () => {
        if (plugin.restartTimer !== timer || plugin.status !== 'restarting' || !this.plugins.includes(plugin)) return
        plugin.restartTimer = null
        // Read the folder again: changed files need a new approval
        const updated = await this.rediscover(plugin)
        updated.crashTimes = plugin.crashTimes
        if (this.canStart(updated)) await this.start(updated)
        this.logPlugin(updated, 'info', `Plugin "${updated.manifest?.name || updated.dirname}" ${updated.status === 'running' ? 'restarted' : `did not restart: ${updated.error || updated.status}`}`)
        this.notifyPluginsChanged()
      }).catch((error) => this.logPlugin(plugin, 'error', `Failed to restart plugin "${plugin.manifest.name}"`, error))
    }, delay)
    timer.unref()
    plugin.restartTimer = timer
  }

  /**
   * @param {PluginManifest} manifest
   * @param {Set<string>} hooks hooks exported by index.js
   * @returns {string|null} why the plugin code cannot run what the manifest has
   */
  getMissingHook(manifest, hooks) {
    /** @type {[string, boolean, string][]} hook, whether the manifest needs it, what needs it */
    const needs = [
      ['onAction', manifest.extensions.some((ext) => !PANEL_EXTENSION_TARGETS.includes(ext.target)), 'action extensions'],
      ['onPanel', manifest.extensions.some((ext) => PANEL_EXTENSION_TARGETS.includes(ext.target)), 'panel extensions'],
      ['onJob', manifest.jobs.length > 0, 'jobs'],
      ['onRequest', manifest.routes.length > 0, 'routes'],
      ['onMetadataSearch', manifest.metadataProviders.length > 0, 'metadata providers'],
      ['onPage', manifest.pages.length > 0, 'pages']
    ]
    for (const [hook, isNeeded, what] of needs) {
      if (isNeeded && !hooks.has(hook)) {
        return `index.js must export an "${hook}" function when the manifest has ${what}`
      }
    }
    return null
  }

  /**
   * Subscribe a plugin to a server event. Handlers run after the event, each with its own copy of the payload.
   * Errors in handlers are logged.
   *
   * @param {PluginEntry} plugin
   * @param {string} name
   * @param {(payload: Object) => any} handler
   * @returns {() => void} unsubscribe
   */
  subscribe(plugin, name, handler) {
    if (!ServerEvents.isKnownEvent(name)) {
      throw new Error(`Unknown server event "${name}". Events: ${ServerEvents.eventNames.join(', ')}`)
    }
    if (typeof handler !== 'function') throw new Error('Event handler must be a function')
    if (plugin.status !== 'starting' && plugin.status !== 'running') {
      throw new Error('A plugin can only subscribe to events while it is running')
    }

    const runId = plugin.runId
    const unsubscribeEvent = ServerEvents.on(name, (payload) => {
      setImmediate(() => {
        if (plugin.runId !== runId || plugin.status !== 'running') return
        Promise.resolve()
          .then(() => handler(structuredClone(payload)))
          .catch((error) => this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" handler for "${name}" failed`, error))
      })
    })
    const unsubscribe = () => {
      unsubscribeEvent()
      plugin.subscriptions = plugin.subscriptions.filter((fn) => fn !== unsubscribe)
    }
    plugin.subscriptions.push(unsubscribe)
    return unsubscribe
  }

  /**
   * Context passed to every plugin hook.
   * Plugins with "apiVersion": 1 get the stable plugin API, others get server internals.
   *
   * @param {PluginEntry} plugin
   * @param {Object} [extra] Hook specific properties
   * @returns {PluginContext}
   */
  getContext(plugin, extra = {}) {
    if (plugin.manifest.apiVersion >= 1) {
      const { userStorage, ...props } = extra
      if (isPlainObject(userStorage)) props.userStorage = createUserStorageApi(this, plugin, userStorage.userId, userStorage.storage)
      return createPluginApiV1(this, plugin, props)
    }
    return {
      Logger,
      Database,
      SocketAuthority,
      TaskManager,
      ShareManager,
      RssFeedManager,
      PodcastManager: this.podcastManager,
      pluginInstance: plugin.instance,
      manifest: plugin.manifest,
      pluginPath: plugin.path,
      ...extra
    }
  }

  /**
   * Do what the plugin API in a plugin's process asks for. Plugin code can send anything,
   * so this checks the arguments and the plugin's permissions.
   *
   * @param {PluginEntry} plugin
   * @param {string} method
   * @param {Object} args
   * @returns {Promise<*>} plain JSON for the plugin
   * @throws {Error} with a message for the plugin
   */
  async handleProcessApiCall(plugin, method, args) {
    const { permissions } = plugin.manifest
    const api = createPluginApiV1(this, plugin)
    /** @param {'users'|'libraryItems'} permission */
    const requirePermission = (permission) => {
      if (!permissions[permission]) throw new Error(`The plugin needs the "${permission}" permission for this: add "${permission}": true to "permissions" in manifest.json`)
    }
    switch (method) {
      case 'storage.write': {
        if (Object.prototype.hasOwnProperty.call(args, 'value')) await api.storage.set(args.key, args.value)
        else await api.storage.delete(args.key)
        return { storage: api.storage.getAll() }
      }
      case 'userStorage.write': {
        const storage = await api.users.storage(args.userId)
        if (Object.prototype.hasOwnProperty.call(args, 'value')) await storage.set(args.key, args.value)
        else await storage.delete(args.key)
        return { storage: storage.getAll() }
      }
      case 'users.storage': {
        const storage = await api.users.storage(args.userId)
        return { storage: storage.getAll() }
      }
      case 'users.get':
        requirePermission('users')
        return api.users.get(args.id)
      case 'users.getConfig':
        return api.users.getConfig(args.userId)
      case 'users.listWithConfig':
        return api.users.listWithConfig()
      case 'libraryItems.get':
        requirePermission('libraryItems')
        return api.libraryItems.get(args.id)
      default:
        throw new Error(`Unknown plugin API call "${method}"`)
    }
  }
}

module.exports = PluginManagerProcess
