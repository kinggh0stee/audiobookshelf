const Path = require('path')
const { setImmediate } = require('timers')
const semver = require('semver')

const fs = require('../libs/fsExtra')
const cron = require('../libs/nodeCron')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const ServerEvents = require('../ServerEvents')
const TaskManager = require('./TaskManager')
const ShareManager = require('./ShareManager')
const RssFeedManager = require('./RssFeedManager')
const { version: serverVersion } = require('../../package.json')
const { isSameOrSubPath } = require('../utils/fileUtils')
const { validatePluginManifest, validateFormValues, getDefaultFormValues, redactSecrets, PANEL_EXTENSION_TARGETS } = require('../utils/pluginManifest')
const { hashPluginFolder, clearRequireCache } = require('../utils/pluginFiles')
const { createPluginApiV1, createUserStorageApi, enqueue, toPlainUser } = require('../utils/pluginApi')
const { PluginError } = require('../utils/pluginError')
const { getExtensionEntity } = require('../utils/pluginEntities')
const { normalizePanel, normalizeRouteResponse, normalizeMetadataMatches } = require('../utils/pluginResults')

/** A plugin init that takes longer than this is marked as failed so the server can start */
const DEFAULT_INIT_TIMEOUT_MS = 30000
/** Hooks run for a request (onAction, onConfigSave, onRequest, onPanel...) fail after this long, so requests do not hang */
const DEFAULT_HOOK_TIMEOUT_MS = 30000
/** Stopping a plugin goes on after this long even if its shutdown hook has not finished */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000
/** A scheduled job that takes longer than this is recorded as failed */
const DEFAULT_JOB_TIMEOUT_MS = 60 * 60 * 1000

/** Hooks a plugin can export, other than init */
const OPTIONAL_HOOKS = ['shutdown', 'onAction', 'onConfigSave', 'onPanel', 'onJob', 'onRequest', 'onMetadataSearch', 'onUserConfigSave']
/** Prefix of the ids of plugin metadata providers: plugin-{pluginId}-{providerName} */
const METADATA_PROVIDER_PREFIX = 'plugin-'

/** Prefix of temporary folders in the plugins folder. Folders starting with "." are not loaded as plugins. */
const INSTALL_TEMP_PREFIX = '.install-'
const BACKUP_TEMP_PREFIX = '.backup-'
const DOWNLOAD_TEMP_PREFIX = '.download-'

/**
 * @typedef {import('../utils/pluginManifest').PluginManifest} PluginManifest
 * @typedef {import('../utils/pluginManifest').PluginExtension} PluginExtension
 *
 * @typedef {import('../utils/pluginManifest').PluginJob} PluginJob
 * @typedef {import('../utils/pluginManifest').PluginRoute} PluginRoute
 * @typedef {import('../models/Plugin').PluginJobState} PluginJobState
 *
 * @typedef PluginModule
 * @property {(context: PluginContext) => Promise<void>|void} init Called when the plugin starts
 * @property {(context: PluginContext) => Promise<void>|void} [shutdown] Called when the plugin stops: disabled, reloaded, updated, uninstalled or on server shutdown
 * @property {(context: PluginActionContext, actionName: string, target: string, data: Object<string, *>) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onAction]
 * @property {(context: PluginContext, config: Object<string, *>) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onConfigSave]
 * @property {(context: PluginContext, extensionName: string, target: string) => Promise<Object|null>|Object|null} [onPanel] Content of an item page panel
 * @property {(context: PluginContext, jobName: string) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onJob] Runs a scheduled job
 * @property {(context: PluginContext, request: PluginRouteRequest) => Promise<{ status?: number, body?: * }|void>|{ status?: number, body?: * }|void} [onRequest] Handles an API route of the plugin
 * @property {(context: PluginContext, providerName: string, query: { title: string, author: string|null, isbn: string|null, asin: string|null, mediaType: 'book' }) => Promise<Object[]>|Object[]} [onMetadataSearch]
 * @property {(context: PluginContext, config: Object<string, *>) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onUserConfigSave] Called before a user's settings for the plugin are saved
 *
 * @typedef PluginRouteRequest
 * @property {string} method
 * @property {string} path the requested path after /api/plugins/{id}/routes, e.g. "/items/abc"
 * @property {string} route the matching route path in the manifest, e.g. "/items/:itemId"
 * @property {Object<string, string>} params
 * @property {Object<string, *>} query
 * @property {*} body
 * @property {Object<string, string>} headers request headers without credentials (authorization, cookie)
 *
 * @typedef PluginHookReturn
 * @property {string} [message] Shown to the user on success
 * @property {string} [error] Fails the request and is shown to the user
 *
 * @typedef PluginContextV0 Context for plugins without "apiVersion" in the manifest
 * @property {typeof import('../Logger')} Logger
 * @property {typeof import('../Database')} Database
 * @property {typeof import('../SocketAuthority')} SocketAuthority
 * @property {typeof import('./TaskManager')} TaskManager
 * @property {typeof import('./ShareManager')} ShareManager
 * @property {typeof import('./RssFeedManager')} RssFeedManager
 * @property {import('./PodcastManager')|null} PodcastManager
 * @property {import('../models/Plugin')} pluginInstance The plugin's db record, holds `config` and `extraData`
 * @property {PluginManifest} manifest
 * @property {string} pluginPath Absolute path to the plugin folder
 *
 * @typedef {PluginContextV0 | import('../utils/pluginApi').PluginApiV1} PluginContext
 *
 * @typedef PluginActionContextProps
 * @property {import('../models/User')} user User that triggered the action
 * @property {import('../models/LibraryItem')} [libraryItem] For item targets, the (expanded) library item
 *
 * @typedef {PluginContext & Object} PluginActionContext
 *
 * @typedef {'running'|'starting'|'disabled'|'awaitingApproval'|'failed'} PluginStatus
 *
 * @typedef PluginEntry
 * @property {string} dirname Folder name in the plugins directory
 * @property {string} path Absolute path to the plugin folder
 * @property {boolean} isDev In the development plugins folder (DEV_PLUGINS_PATH): runs without approval
 * @property {PluginManifest|null} manifest
 * @property {PluginModule|null} module Set while the plugin is starting or running
 * @property {import('../models/Plugin')|null} instance The plugin's db record
 * @property {string|null} hash Hash of the plugin files, compared with the approved hash
 * @property {PluginStatus} status
 * @property {string|null} error Why the plugin is not running
 * @property {(() => void)[]} subscriptions Unsubscribe functions of the plugin's server event handlers
 * @property {number} runId Changes every time the plugin starts or stops, so handlers from an earlier run stop
 * @property {import('../libs/nodeCron/scheduled-task')[]} jobTasks Scheduled tasks of the plugin's jobs, while it runs
 * @property {Map<string, PluginJobState>} runningJobs Jobs that are running, by name
 * @property {Set<AbortController>} hookControllers Abort the signals of hooks that are running when the plugin stops
 *
 * @typedef PluginHookResult
 * @property {boolean} success
 * @property {string|null} message Message from the plugin to show the user
 * @property {boolean} [threw] True if the plugin hook threw or timed out
 * @property {boolean} [timedOut]
 */

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * @param {string} path
 * @returns {Promise<string>} the real path, or the resolved path when it does not exist
 */
const realpathOrResolve = (path) => fs.realpath(path).catch(() => Path.resolve(path))

class TimeoutError extends Error {}
class PluginStoppedError extends Error {}

/**
 * @param {number} ms
 * @returns {string} e.g. "30 seconds" or "60 minutes"
 */
function formatDuration(ms) {
  return ms >= 120000 ? `${Math.round(ms / 60000)} minutes` : `${ms / 1000} seconds`
}

/**
 * Reject with a TimeoutError if `promise` has not settled after `ms`
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} message
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, message) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

class PluginManager {
  constructor() {
    /** Plugins are opt-in with env ALLOW_PLUGINS=1 */
    this.enabled = false
    /** @type {string|null} */
    this.pluginsPath = null
    /** @type {string|null} Plugins in this folder run without approval, for plugin development (env DEV_PLUGINS_PATH) */
    this.devPluginsPath = null
    /** @type {string|null} Why no plugins were loaded, shown to admins */
    this.loadError = null
    /** @type {PluginEntry[]} Every folder found in the plugins directories, including ones that are not running */
    this.plugins = []
    /** @type {import('./PodcastManager')|null} */
    this.podcastManager = null
    this.initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS
    this.hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS
    this.shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS
    /** Starting, stopping, installing and removing plugins happen one at a time */
    this.lifecycleQueue = Promise.resolve()
    /** @type {Map<string, Promise<void>>} Writes to each plugin storage and each user's plugin data happen one at a time */
    this.storageQueues = new Map()
  }

  get PluginError() {
    return PluginError
  }

  /** @returns {readonly string[]} server events plugins can subscribe to */
  get eventNames() {
    return ServerEvents.eventNames
  }

  /** @returns {string} the plugins folder, {MetadataPath}/plugins */
  getDefaultPluginsPath() {
    return Path.join(global.MetadataPath, 'plugins')
  }

  /** @returns {string|null} the development plugins folder, env DEV_PLUGINS_PATH */
  getDevPluginsPath() {
    return process.env.DEV_PLUGINS_PATH ? Path.resolve(process.env.DEV_PLUGINS_PATH) : null
  }

  /** @returns {PluginEntry[]} */
  get loadedPlugins() {
    return this.plugins.filter((plugin) => this.isLoaded(plugin))
  }

  /**
   * @param {PluginEntry} plugin
   * @returns {boolean}
   */
  isLoaded(plugin) {
    return plugin.status === 'running'
  }

  /**
   * Run lifecycle operations one at a time
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  runExclusive(fn) {
    const result = this.lifecycleQueue.then(fn)
    this.lifecycleQueue = result.then(
      () => {},
      () => {}
    )
    return result
  }

  /**
   * Find, check and start the plugins in the plugins directories.
   * Stops plugins that are running, so this can be called again.
   *
   * @param {Object} options
   * @param {import('./PodcastManager')} [options.podcastManager]
   * @param {string} [options.pluginsPath] Defaults to {MetadataPath}/plugins
   * @param {string|null} [options.devPluginsPath] Defaults to env DEV_PLUGINS_PATH
   * @param {boolean} [options.enabled] Defaults to env ALLOW_PLUGINS=1
   * @param {number} [options.initTimeoutMs] How long each plugin init can take
   * @param {number} [options.hookTimeoutMs] How long hooks run for a request can take
   * @param {number} [options.shutdownTimeoutMs] How long each plugin shutdown can take
   * @param {number} [options.jobTimeoutMs] How long each scheduled job run can take
   */
  init({ podcastManager = null, pluginsPath = null, devPluginsPath, enabled = process.env.ALLOW_PLUGINS === '1', initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS, hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS, shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS, jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS } = {}) {
    return this.runExclusive(async () => {
      await this.stopAll()
      this.enabled = !!enabled
      this.plugins = []
      this.loadError = null
      this.initTimeoutMs = initTimeoutMs
      this.hookTimeoutMs = hookTimeoutMs
      this.shutdownTimeoutMs = shutdownTimeoutMs
      this.jobTimeoutMs = jobTimeoutMs
      if (!this.enabled) {
        Logger.debug('[PluginManager] Plugins are not enabled (set ALLOW_PLUGINS=1 to enable)')
        return
      }

      this.podcastManager = podcastManager
      this.pluginsPath = pluginsPath || this.getDefaultPluginsPath()
      const devPath = devPluginsPath === undefined ? this.getDevPluginsPath() : devPluginsPath
      this.devPluginsPath = devPath ? Path.resolve(devPath) : null
      Logger.info(`[PluginManager] Plugins are enabled. Loading plugins from "${this.pluginsPath}"${this.devPluginsPath ? ` and development plugins from "${this.devPluginsPath}"` : ''}`)

      try {
        await fs.ensureDir(this.pluginsPath)
      } catch (error) {
        this.loadError = `Failed to create the plugins folder: ${error.message}`
        Logger.error(`[PluginManager] Failed to create plugins directory "${this.pluginsPath}"`, error)
        return
      }

      await this.removeTempFolders()
      await this.loadAll()
    })
  }

  /**
   * Remove folders left in the plugins folder by an install that did not finish
   */
  async removeTempFolders() {
    const names = await fs.readdir(this.pluginsPath).catch(() => [])
    for (const name of names) {
      if (name.startsWith(INSTALL_TEMP_PREFIX) || name.startsWith(DOWNLOAD_TEMP_PREFIX)) {
        await fs.remove(Path.join(this.pluginsPath, name)).catch((error) => Logger.error(`[PluginManager] Failed to remove "${name}" from the plugins folder`, error))
      } else if (name.startsWith(BACKUP_TEMP_PREFIX)) {
        Logger.warn(`[PluginManager] The plugins folder has "${name}", a copy of a plugin from an update that did not finish. Remove it once the plugin works.`)
      }
    }
  }

  /**
   * Check the plugin folders then find, check and start the plugins in them
   */
  async loadAll() {
    this.loadError = null
    // A restored backup can be from an older version of the plugin system
    try {
      const addedColumns = await Database.pluginModel.addMissingColumns()
      if (addedColumns.length) Logger.info(`[PluginManager] Added columns ${addedColumns.join(', ')} to the plugins table`)
    } catch (error) {
      this.loadError = `Failed to update the plugins table: ${error.message}`
      Logger.error(`[PluginManager] ${this.loadError}`)
      return
    }

    let libraryFolderPath = null
    try {
      libraryFolderPath = await this.getLibraryFolderOverlappingPluginsPath()
    } catch (error) {
      this.loadError = `Failed to check the plugins folder against library folders: ${error.message}`
      Logger.error(`[PluginManager] ${this.loadError}`)
      return
    }
    if (libraryFolderPath) {
      this.loadError = `No plugins were loaded: a plugins folder overlaps the library folder "${libraryFolderPath}". Users who can upload can write files in library folders, so the two must not overlap.`
      Logger.error(`[PluginManager] ${this.loadError}`)
      return
    }

    const folders = (await this.getPluginDirnames(this.pluginsPath)).map((dirname) => ({ basePath: this.pluginsPath, dirname, isDev: false }))
    if (this.devPluginsPath) {
      folders.push(...(await this.getPluginDirnames(this.devPluginsPath)).map((dirname) => ({ basePath: this.devPluginsPath, dirname, isDev: true })))
    }
    for (const folder of folders) {
      this.plugins.push(await this.discover(folder))
    }

    for (const plugin of this.plugins) {
      if (this.canStart(plugin)) await this.start(plugin)
    }

    const awaitingApproval = this.plugins.filter((plugin) => plugin.status === 'awaitingApproval').length
    Logger.info(`[PluginManager] ${this.loadedPlugins.length} of ${this.plugins.length} plugin(s) running${awaitingApproval ? `, ${awaitingApproval} waiting for approval by the root user` : ''}`)
  }

  /**
   * Plugins must not load from a folder that is inside a library folder, or that contains one,
   * because users who can upload can write files there.
   *
   * @returns {Promise<string|null>} path of the first library folder that overlaps a plugins folder
   */
  async getLibraryFolderOverlappingPluginsPath() {
    const pluginsRealPaths = [await realpathOrResolve(this.pluginsPath)]
    if (this.devPluginsPath) pluginsRealPaths.push(await realpathOrResolve(this.devPluginsPath))
    const libraryFolders = await Database.libraryFolderModel.findAll({ attributes: ['path'] })
    for (const libraryFolder of libraryFolders) {
      if (!libraryFolder.path) continue
      const folderRealPath = await realpathOrResolve(libraryFolder.path)
      for (const pluginsRealPath of pluginsRealPaths) {
        if (isSameOrSubPath(folderRealPath, pluginsRealPath) || isSameOrSubPath(pluginsRealPath, folderRealPath)) {
          return libraryFolder.path
        }
      }
    }
    return null
  }

  /**
   * Folders (or symlinks to folders) in a plugins directory, sorted by name. Names starting with "." are skipped.
   *
   * @param {string} basePath
   * @returns {Promise<string[]>}
   */
  async getPluginDirnames(basePath) {
    let entries = []
    try {
      entries = await fs.readdir(basePath)
    } catch (error) {
      Logger.error(`[PluginManager] Failed to read plugins directory "${basePath}"`, error)
      return []
    }

    const dirnames = []
    for (const name of entries.sort()) {
      if (name.startsWith('.')) continue
      const stat = await fs.stat(Path.join(basePath, name)).catch(() => null)
      if (stat?.isDirectory()) dirnames.push(name)
    }
    return dirnames
  }

  /**
   * Read and validate manifest.json in a plugin folder, and check it can run on this server
   *
   * @param {string} pluginPath
   * @returns {Promise<PluginManifest>}
   * @throws {Error} with a message for admins
   */
  async readManifest(pluginPath) {
    const manifestPath = Path.join(pluginPath, 'manifest.json')
    if (!(await fs.pathExists(manifestPath))) throw new Error('manifest.json not found')

    let manifestJson = null
    try {
      manifestJson = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
    } catch (error) {
      throw new Error(`manifest.json is not valid JSON: ${error.message}`)
    }

    const { manifest, errors } = validatePluginManifest(manifestJson)
    if (!manifest) throw new Error(`Invalid manifest.json: ${errors.join('; ')}`)
    return manifest
  }

  /**
   * @param {PluginManifest} manifest
   * @returns {string|null} why the plugin cannot run on this server
   */
  getIncompatibility(manifest) {
    if (manifest.requiredServerVersion && !semver.satisfies(serverVersion, manifest.requiredServerVersion, { includePrerelease: true })) {
      return `Requires server version "${manifest.requiredServerVersion}" but server is v${serverVersion}`
    }
    return null
  }

  /**
   * Read a plugin folder: its manifest, the hash of its files and its db record. Does not run any plugin code.
   *
   * @param {{ basePath: string, dirname: string, isDev: boolean }} folder
   * @returns {Promise<PluginEntry>} with status "failed", "awaitingApproval" or "disabled"
   */
  async discover({ basePath, dirname, isDev }) {
    /** @type {PluginEntry} */
    const plugin = {
      dirname,
      path: Path.join(basePath, dirname),
      isDev,
      manifest: null,
      module: null,
      instance: null,
      hash: null,
      status: 'failed',
      error: null,
      subscriptions: [],
      runId: 0,
      jobTasks: [],
      runningJobs: new Map(),
      hookControllers: new Set()
    }

    try {
      plugin.manifest = await this.readManifest(plugin.path)
      if (!(await fs.pathExists(Path.join(plugin.path, 'index.js')))) throw new Error('index.js not found')

      const duplicate = this.plugins.find((p) => p !== plugin && p.manifest?.id === plugin.manifest.id)
      if (duplicate) {
        throw new Error(`A plugin with id "${plugin.manifest.id}" is already in "${duplicate.path}"`)
      }

      const incompatibility = this.getIncompatibility(plugin.manifest)
      if (incompatibility) throw new Error(incompatibility)

      if (!isDev) plugin.hash = await hashPluginFolder(plugin.path)
      plugin.instance = await Database.pluginModel.findByPk(plugin.manifest.id)
      plugin.status = this.getStoppedStatus(plugin)
    } catch (error) {
      plugin.status = 'failed'
      plugin.error = error.message
      Logger.error(`[PluginManager] Plugin in "${plugin.path}" cannot be loaded: ${error.message}`)
    }
    return plugin
  }

  /**
   * @param {PluginEntry} plugin
   * @returns {'awaitingApproval'|'disabled'}
   */
  getStoppedStatus(plugin) {
    if (plugin.isDev) return 'disabled'
    if (!plugin.hash || !plugin.instance?.approvedHash || plugin.instance.approvedHash !== plugin.hash) return 'awaitingApproval'
    return 'disabled'
  }

  /**
   * @param {PluginEntry} plugin
   * @returns {boolean} the plugin is approved, enabled and not running
   */
  canStart(plugin) {
    if (plugin.status !== 'disabled') return false
    if (plugin.isDev) return plugin.instance?.isEnabled !== false
    return !!plugin.instance?.isEnabled
  }

  /**
   * Create or update the plugin's db record from its manifest
   *
   * @param {PluginEntry} plugin
   * @param {Object} [updates] values to set on the record
   * @returns {Promise<import('../models/Plugin')>}
   */
  async saveRecord(plugin, updates = {}) {
    const { manifest } = plugin
    const defaultConfig = getDefaultFormValues(manifest.config?.formFields)
    let instance = await Database.pluginModel.findByPk(manifest.id)
    if (!instance) {
      instance = Database.pluginModel.build({
        id: manifest.id,
        config: Object.keys(defaultConfig).length ? defaultConfig : null,
        isEnabled: false
      })
    }
    instance.set({ name: manifest.name, version: manifest.version, ...updates })

    // Fill in defaults for config fields added since the config was last saved
    const currentConfig = isPlainObject(instance.config) ? instance.config : {}
    if (Object.keys(defaultConfig).some((key) => !(key in currentConfig))) {
      instance.config = { ...defaultConfig, ...currentConfig }
    }
    if (instance.isNewRecord || instance.changed()) await instance.save()
    plugin.instance = instance
    return instance
  }

  /**
   * @param {PluginEntry} plugin
   * @returns {Promise<string[]>} the plugin folder and its real path
   */
  async getFolderPaths(plugin) {
    return [plugin.path, await realpathOrResolve(plugin.path)]
  }

  /**
   * Load the plugin code and call its init hook
   *
   * @param {PluginEntry} plugin
   */
  async start(plugin) {
    const { manifest } = plugin
    plugin.error = null
    plugin.runId++
    try {
      await this.saveRecord(plugin, plugin.isDev && !plugin.instance ? { isEnabled: true } : {})

      clearRequireCache(await this.getFolderPaths(plugin))
      /** @type {PluginModule} */
      const pluginModule = require(Path.join(plugin.path, 'index.js'))
      if (typeof pluginModule?.init !== 'function') {
        throw new Error('index.js must export an "init" function')
      }
      for (const hook of OPTIONAL_HOOKS) {
        if (pluginModule[hook] !== undefined && typeof pluginModule[hook] !== 'function') {
          throw new Error(`"${hook}" exported by index.js must be a function`)
        }
      }
      const missingHook = this.getMissingHook(manifest, pluginModule)
      if (missingHook) throw new Error(missingHook)
      plugin.module = pluginModule
    } catch (error) {
      plugin.status = 'failed'
      plugin.error = error.message
      Logger.error(`[PluginManager] Failed to load plugin "${manifest.name}"`, error)
      await this.cleanUp(plugin)
      return
    }

    plugin.status = 'starting'
    try {
      const initPromise = Promise.resolve().then(() => plugin.module.init(this.getContext(plugin)))
      await withTimeout(initPromise, this.initTimeoutMs, `timed out after ${formatDuration(this.initTimeoutMs)}`)
      plugin.status = 'running'
      this.scheduleJobs(plugin)
      Logger.info(`[PluginManager] Started plugin "${manifest.name}" v${manifest.version}${plugin.isDev ? ' (development)' : ''}`)
    } catch (error) {
      plugin.status = 'failed'
      plugin.error = `init failed: ${error?.message || error}`
      Logger.error(`[PluginManager] Plugin "${manifest.name}" init failed`, error)
      await this.cleanUp(plugin)
    }
  }

  /**
   * @param {PluginManifest} manifest
   * @param {PluginModule} pluginModule
   * @returns {string|null} why the plugin code cannot run what the manifest has
   */
  getMissingHook(manifest, pluginModule) {
    /** @type {[string, boolean, string][]} hook, whether the manifest needs it, what needs it */
    const needs = [
      ['onAction', manifest.extensions.some((ext) => !PANEL_EXTENSION_TARGETS.includes(ext.target)), 'action extensions'],
      ['onPanel', manifest.extensions.some((ext) => PANEL_EXTENSION_TARGETS.includes(ext.target)), 'panel extensions'],
      ['onJob', manifest.jobs.length > 0, 'jobs'],
      ['onRequest', manifest.routes.length > 0, 'routes'],
      ['onMetadataSearch', manifest.metadataProviders.length > 0, 'metadata providers']
    ]
    for (const [hook, isNeeded, what] of needs) {
      if (isNeeded && typeof pluginModule[hook] !== 'function') {
        return `index.js must export an "${hook}" function when the manifest has ${what}`
      }
    }
    return null
  }

  /**
   * Call the plugin shutdown hook, then remove its event handlers and unload its code.
   * The caller sets the status.
   *
   * @param {PluginEntry} plugin
   */
  async stop(plugin) {
    // No new job runs while the plugin shuts down
    this.stopJobs(plugin)
    if (plugin.status === 'running' && typeof plugin.module?.shutdown === 'function') {
      try {
        const shutdownPromise = Promise.resolve().then(() => plugin.module.shutdown(this.getContext(plugin)))
        await withTimeout(shutdownPromise, this.shutdownTimeoutMs, `timed out after ${formatDuration(this.shutdownTimeoutMs)}`)
      } catch (error) {
        Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" shutdown failed`, error)
      }
    }
    if (plugin.status === 'running' || plugin.status === 'starting') {
      Logger.info(`[PluginManager] Stopped plugin "${plugin.manifest.name}"`)
    }
    await this.cleanUp(plugin)
  }

  /**
   * @param {PluginEntry} plugin
   */
  async cleanUp(plugin) {
    plugin.runId++
    this.stopJobs(plugin)
    for (const unsubscribe of plugin.subscriptions.splice(0)) unsubscribe()
    // Hooks that are still running can stop their work
    for (const controller of plugin.hookControllers) controller.abort(new Error('The plugin stopped'))
    plugin.hookControllers.clear()
    plugin.module = null
    clearRequireCache(await this.getFolderPaths(plugin))
  }

  /**
   * Stop all running plugins, e.g. when the server stops. Does not change whether they are enabled.
   */
  async stopAll() {
    for (const plugin of this.plugins) {
      if (plugin.status !== 'running') continue
      await this.stop(plugin)
      plugin.status = this.getStoppedStatus(plugin)
    }
  }

  /**
   * Stop all plugins, for server shutdown
   */
  shutdown() {
    return this.runExclusive(() => this.stopAll())
  }

  /**
   * Read the plugin folders again and start the plugins that are approved and enabled.
   * Used after a backup is restored, and by the root user to pick up plugins copied into the plugins folder.
   */
  reloadAll() {
    return this.runExclusive(async () => {
      if (!this.enabled) return
      await this.stopAll()
      this.plugins = []
      await this.loadAll()
      this.notifyPluginsChanged()
    })
  }

  /**
   * Read a plugin folder again, replacing its entry
   *
   * @param {PluginEntry} plugin
   * @returns {Promise<PluginEntry>}
   */
  async rediscover(plugin) {
    const index = this.plugins.indexOf(plugin)
    if (index >= 0) this.plugins.splice(index, 1)
    const updated = await this.discover({ basePath: Path.dirname(plugin.path), dirname: plugin.dirname, isDev: plugin.isDev })
    if (index >= 0) this.plugins.splice(index, 0, updated)
    else this.plugins.push(updated)
    return updated
  }

  /**
   * Approve the plugin files (if needed) and start the plugin.
   *
   * @param {string} id
   * @param {Object} [options]
   * @param {string} [options.hash] Hash of the files the root user saw. Needed to approve new or changed files.
   * @returns {Promise<PluginEntry>}
   * @throws {PluginError}
   */
  enablePlugin(id, { hash = null } = {}) {
    return this.runExclusive(async () => {
      const existing = this.getPlugin(id)
      if (!existing) throw new PluginError(404, 'Plugin not found')
      if (existing.status === 'running') return existing

      await this.stop(existing)
      const plugin = await this.rediscover(existing)
      if (plugin.status === 'failed') throw new PluginError(400, plugin.error)

      /** @type {Object} */
      const updates = { isEnabled: true }
      if (!plugin.isDev && plugin.status === 'awaitingApproval') {
        if (!hash || hash !== plugin.hash) {
          throw new PluginError(409, 'The plugin files changed since the page loaded. Check the plugin again before enabling it.')
        }
        updates.approvedHash = plugin.hash
        Logger.info(`[PluginManager] Plugin "${plugin.manifest.name}" v${plugin.manifest.version} approved (files ${plugin.hash})`)
      }
      await this.saveRecord(plugin, updates)
      plugin.status = 'disabled'
      await this.start(plugin)
      this.notifyPluginsChanged()
      return plugin
    })
  }

  /**
   * Stop a plugin and keep it stopped when the server restarts
   *
   * @param {string} id
   * @returns {Promise<PluginEntry>}
   * @throws {PluginError}
   */
  disablePlugin(id) {
    return this.runExclusive(async () => {
      const existing = this.getPlugin(id)
      if (!existing) throw new PluginError(404, 'Plugin not found')
      await this.stop(existing)
      const record = await Database.pluginModel.findByPk(existing.manifest.id)
      if (record) {
        record.isEnabled = false
        await record.save()
      } else if (existing.isDev) {
        await this.saveRecord(existing, { isEnabled: false })
      }
      // Read the folder again for its current status, e.g. files that changed need approval
      const plugin = await this.rediscover(existing)
      this.notifyPluginsChanged()
      return plugin
    })
  }

  /**
   * Stop the plugin, read its folder again and start it if it is approved and enabled.
   * Files that changed need a new approval.
   *
   * @param {string} id
   * @returns {Promise<PluginEntry>}
   * @throws {PluginError}
   */
  reloadPlugin(id) {
    return this.runExclusive(async () => {
      const existing = this.getPlugin(id)
      if (!existing) throw new PluginError(404, 'Plugin not found')
      await this.stop(existing)
      const plugin = await this.rediscover(existing)
      if (this.canStart(plugin)) await this.start(plugin)
      this.notifyPluginsChanged()
      return plugin
    })
  }

  /**
   * Stop the plugin and delete its folder
   *
   * @param {string} id
   * @param {Object} [options]
   * @param {boolean} [options.deleteData] Also delete its config and storage
   * @throws {PluginError}
   */
  uninstallPlugin(id, { deleteData = false } = {}) {
    return this.runExclusive(async () => {
      const plugin = this.getPlugin(id)
      if (!plugin) throw new PluginError(404, 'Plugin not found')
      if (plugin.isDev) throw new PluginError(400, 'Plugins in the development plugins folder cannot be uninstalled here')

      await this.stop(plugin)
      // A symlink is removed, not the folder it links to
      await fs.remove(plugin.path)
      this.plugins = this.plugins.filter((p) => p !== plugin)

      const instance = await Database.pluginModel.findByPk(plugin.manifest.id)
      if (instance && deleteData) {
        await instance.destroy()
      } else if (instance) {
        instance.set({ isEnabled: false, approvedHash: null, source: null })
        await instance.save()
      }
      Logger.info(`[PluginManager] Uninstalled plugin "${plugin.manifest.name}"${deleteData ? ' and deleted its data' : ''}`)
      this.notifyPluginsChanged()
    })
  }

  /**
   * @returns {Promise<string>} path of a new empty temporary folder in the plugins folder
   */
  async createTempFolder() {
    const tempPath = Path.join(this.pluginsPath, `${INSTALL_TEMP_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await fs.ensureDir(tempPath)
    return tempPath
  }

  /**
   * @returns {string} path for a temporary download in the plugins folder
   */
  getTempDownloadPath() {
    return Path.join(this.pluginsPath, `${DOWNLOAD_TEMP_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`)
  }

  /**
   * Install or update a plugin from a folder with its files, approve it and start it.
   * An update that fails to start is rolled back to the previous version.
   *
   * @param {string} folderPath folder with manifest.json and index.js, in the plugins folder (see createTempFolder). It is moved.
   * @param {Object} options
   * @param {import('../models/Plugin').PluginSource|null} options.source
   * @param {(existing: PluginEntry|null) => void} [options.checkExisting] throws to refuse replacing the installed plugin
   * @returns {Promise<{ plugin: PluginEntry, message: string|null }>}
   * @throws {PluginError}
   */
  installPluginFromFolder(folderPath, { source = null, checkExisting = null } = {}) {
    return this.runExclusive(async () => {
      let manifest = null
      try {
        manifest = await this.readManifest(folderPath)
        if (!(await fs.pathExists(Path.join(folderPath, 'index.js')))) throw new Error('index.js not found')
      } catch (error) {
        throw new PluginError(400, error.message)
      }
      const incompatibility = this.getIncompatibility(manifest)
      if (incompatibility) throw new PluginError(400, incompatibility)

      const existing = this.plugins.find((p) => p.manifest?.id === manifest.id) || null
      if (existing?.isDev) {
        throw new PluginError(400, `A plugin with id "${manifest.id}" is in the development plugins folder`)
      }
      if (checkExisting) checkExisting(existing)

      let targetPath = Path.join(this.pluginsPath, manifest.id)
      if (existing) {
        targetPath = existing.path
        if ((await fs.lstat(targetPath)).isSymbolicLink()) {
          throw new PluginError(400, `The folder of the installed plugin, "${existing.dirname}", is a symlink. Update the plugin where the symlink points to.`)
        }
      } else if (await fs.pathExists(targetPath)) {
        throw new PluginError(409, `The plugins folder already has a folder named "${manifest.id}"`)
      }

      const previousRecord = await Database.pluginModel.findByPk(manifest.id)
      const previousValues = previousRecord ? { isEnabled: previousRecord.isEnabled, approvedHash: previousRecord.approvedHash, source: previousRecord.source, name: previousRecord.name, version: previousRecord.version } : null
      const wasRunning = existing?.status === 'running'

      let backupPath = null
      if (existing) {
        await this.stop(existing)
        this.plugins = this.plugins.filter((p) => p !== existing)
        backupPath = Path.join(this.pluginsPath, `${BACKUP_TEMP_PREFIX}${existing.dirname}-${Date.now()}`)
        await fs.move(existing.path, backupPath)
      }

      const restorePrevious = async () => {
        await fs.remove(targetPath)
        if (backupPath) await fs.move(backupPath, targetPath)
        const record = await Database.pluginModel.findByPk(manifest.id)
        if (record && previousValues) {
          record.set(previousValues)
          await record.save()
        } else if (record) {
          await record.destroy()
        }
        if (existing) {
          const restored = await this.discover({ basePath: Path.dirname(targetPath), dirname: Path.basename(targetPath), isDev: false })
          this.plugins.push(restored)
          if (wasRunning && this.canStart(restored)) await this.start(restored)
        }
      }

      try {
        await fs.move(folderPath, targetPath)
      } catch (error) {
        Logger.error(`[PluginManager] Failed to move plugin "${manifest.name}" into the plugins folder`, error)
        await restorePrevious()
        throw new PluginError(500, `Failed to move the plugin into the plugins folder: ${error.message}`)
      }

      const plugin = await this.discover({ basePath: Path.dirname(targetPath), dirname: Path.basename(targetPath), isDev: false })
      if (plugin.status !== 'failed') {
        await this.saveRecord(plugin, { isEnabled: true, approvedHash: plugin.hash, source })
        plugin.status = 'disabled'
        await this.start(plugin)
      }

      if (plugin.status !== 'running' && existing) {
        const error = plugin.error
        await this.cleanUp(plugin)
        await restorePrevious()
        this.notifyPluginsChanged()
        throw new PluginError(400, `Version ${manifest.version} of "${manifest.name}" failed to start, so the installed version was put back. ${error}`)
      }

      this.plugins.push(plugin)
      if (backupPath) {
        await fs.remove(backupPath).catch((error) => Logger.error(`[PluginManager] Failed to remove "${backupPath}"`, error))
      }
      Logger.info(`[PluginManager] ${existing ? 'Updated' : 'Installed'} plugin "${manifest.name}" v${manifest.version}${source ? ` from "${source.repositoryName}"` : ''}`)
      this.notifyPluginsChanged()

      return {
        plugin,
        message: plugin.status === 'running' ? null : `The plugin was installed but failed to start: ${plugin.error}`
      }
    })
  }

  /**
   * Tell clients that plugins changed, so they load the plugin extensions again
   */
  notifyPluginsChanged() {
    SocketAuthority.emitter('plugins_updated', null)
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
          .catch((error) => Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" handler for "${name}" failed`, error))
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
      return createPluginApiV1(this, plugin, extra)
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
   * @param {string} id
   * @returns {PluginEntry|null} plugin with a valid manifest, running or not
   */
  getPlugin(id) {
    if (typeof id !== 'string') return null
    const pluginId = id.toLowerCase()
    return this.plugins.find((plugin) => plugin.manifest?.id === pluginId) || null
  }

  /**
   * @param {string} id
   * @returns {PluginEntry|null} plugin if it is running
   */
  getLoadedPlugin(id) {
    const plugin = this.getPlugin(id)
    return plugin && this.isLoaded(plugin) ? plugin : null
  }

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
   * @param {import('../models/User')} user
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
   * @returns {Promise<{ ok: true, value: * } | { ok: false, timedOut: boolean }>}
   */
  async runHook(plugin, hookName, contextProps, args, { timeoutMs = this.hookTimeoutMs } = {}) {
    if (!plugin.module || typeof plugin.module[hookName] !== 'function') {
      Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" cannot run ${hookName}: the plugin is not running or has no ${hookName} hook`)
      return { ok: false, timedOut: false }
    }
    const pluginModule = plugin.module
    const controller = new AbortController()
    plugin.hookControllers.add(controller)
    // Stop waiting for the hook when the plugin stops
    const stopped = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(new PluginStoppedError(`stopped while ${hookName} was running`)), { once: true }))
    try {
      const hookPromise = Promise.resolve().then(() => pluginModule[hookName](this.getContext(plugin, { ...contextProps, signal: controller.signal }), ...args))
      const value = await withTimeout(Promise.race([hookPromise, stopped]), timeoutMs, `${hookName} timed out after ${formatDuration(timeoutMs)}`)
      return { ok: true, value }
    } catch (error) {
      if (error instanceof TimeoutError) {
        controller.abort(error)
        Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" ${error.message}`)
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
   * @param {import('../models/User')} user
   * @param {PluginExtension} extension
   * @param {*} entityId
   * @returns {Promise<import('../utils/pluginEntities').PluginExtensionEntity>}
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
   * @param {import('../models/User')|import('../utils/pluginApi').PluginPlainUser} user
   * @returns {Promise<Object>}
   */
  async getUserContext(plugin, user) {
    const userData = await this.getUserData(plugin, user.id)
    return {
      user: toPlainUser(user),
      userConfig: this.getUserConfig(plugin, userData),
      userStorage: createUserStorageApi(this, plugin, user.id, userData)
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
   * @param {import('../models/User')} user
   * @param {Object} entityJson what the panel is shown for as plain JSON (see getExtensionEntity)
   * @returns {Promise<{ panel: import('../utils/pluginResults').PluginPanel|null } | { error: string, status: number }>}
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

  /**
   * Validate and save plugin config. A running plugin's onConfigSave hook can reject the config by returning { error }.
   * Keys in the stored config that are not config form fields are kept.
   * Password fields left empty keep their saved value; null clears them.
   *
   * @param {PluginEntry} plugin
   * @param {*} configInput
   * @returns {Promise<PluginHookResult & { errors?: string[] }>}
   */
  async saveConfig(plugin, configInput) {
    const formFields = plugin.manifest.config?.formFields || []
    if (!formFields.some((field) => field.type !== 'section')) {
      return { success: false, message: null, errors: ['Plugin has no config'] }
    }
    if (!plugin.instance) {
      return { success: false, message: null, errors: ['Enable the plugin before changing its settings'] }
    }

    const currentConfig = isPlainObject(plugin.instance.config) ? plugin.instance.config : {}
    const { values, errors, hiddenFields } = validateFormValues(formFields, configInput, { storedValues: currentConfig })
    if (!errors.length) errors.push(...(await this.checkFormEntityValues(formFields, values, hiddenFields, null)))
    if (errors.length) {
      return { success: false, message: null, errors }
    }

    let hookResult = { success: true, message: null }
    if (plugin.status === 'running' && typeof plugin.module.onConfigSave === 'function') {
      hookResult = await this.callHook(plugin, 'onConfigSave', {}, [values])
      if (!hookResult.success) return hookResult
    }

    plugin.instance.config = { ...currentConfig, ...values }
    await plugin.instance.save()
    Logger.info(`[PluginManager] Saved config for plugin "${plugin.manifest.name}"`)
    return hookResult
  }

  /**
   * Check that the libraries and users picked in library and user fields exist.
   * Ids that do not exist, or libraries the user cannot access, are left out.
   * A required field that is shown and has none left is an error.
   *
   * @param {import('../utils/pluginManifest').PluginFormField[]} formFields
   * @param {Object<string, *>} values validated values, changed in place
   * @param {string[]} hiddenFields fields hidden by a showIf condition
   * @param {import('../models/User')|null} user the user filling in the form, null for the settings for admins
   * @returns {Promise<string[]>} errors
   */
  async checkFormEntityValues(formFields, values, hiddenFields, user) {
    const errors = []
    for (const field of formFields) {
      if ((field.type !== 'library' && field.type !== 'user') || !values[field.name] || !values[field.name].length) continue
      const ids = Array.isArray(values[field.name]) ? values[field.name] : [values[field.name]]
      const model = field.type === 'library' ? Database.libraryModel : Database.userModel
      const existing = new Set((await model.findAll({ where: { id: ids }, attributes: ['id'] })).map((record) => record.id))
      const kept = ids.filter((id) => existing.has(id) && (field.type !== 'library' || !user || user.checkCanAccessLibrary(id)))
      if (kept.length !== ids.length) {
        Logger.warn(`[PluginManager] Left out ${ids.length - kept.length} unknown ${field.type} id(s) from "${field.name}"`)
      }
      values[field.name] = Array.isArray(values[field.name]) ? kept : kept[0] || null
      if (field.required && !hiddenFields.includes(field.name) && !kept.length) {
        errors.push(`"${field.label}" is required`)
      }
    }
    return errors
  }

  /**
   * @param {PluginEntry} plugin
   * @param {string} userId
   * @returns {Promise<import('../models/PluginUserData')|null>}
   */
  getUserData(plugin, userId) {
    return Database.pluginUserDataModel.findOne({ where: { pluginId: plugin.manifest.id, userId } })
  }

  /**
   * Change a user's data for a plugin and save it. Changes to the same user's data happen one at a time.
   *
   * @param {PluginEntry} plugin
   * @param {string} userId
   * @param {(userData: import('../models/PluginUserData')) => void} change changes the record
   * @returns {Promise<void>}
   */
  updateUserData(plugin, userId, change) {
    return enqueue(this.storageQueues, `user:${plugin.manifest.id}:${userId}`, async () => {
      const [userData] = await Database.pluginUserDataModel.findOrCreate({ where: { pluginId: plugin.manifest.id, userId } })
      change(userData)
      if (userData.changed()) await userData.save()
    })
  }

  /**
   * @param {PluginEntry} plugin
   * @param {import('../models/PluginUserData')|null} userData
   * @returns {Object<string, *>} the user's settings for the plugin, with defaults for fields they did not save
   */
  getUserConfig(plugin, userData) {
    const defaults = getDefaultFormValues(plugin.manifest.userConfig?.formFields)
    return { ...defaults, ...(isPlainObject(userData?.config) ? structuredClone(userData.config) : {}) }
  }

  /**
   * @param {PluginEntry} plugin
   * @returns {Promise<{ user: import('../utils/pluginApi').PluginPlainUser, config: Object<string, *> }[]>} active users who saved settings for the plugin
   */
  async listUsersWithConfig(plugin) {
    const userDatas = await Database.pluginUserDataModel.findAll({
      where: { pluginId: plugin.manifest.id },
      include: { model: Database.userModel, attributes: ['id', 'username', 'type', 'isActive'] }
    })
    return userDatas.filter((userData) => isPlainObject(userData.config) && userData.user?.isActive).map((userData) => ({ user: toPlainUser(userData.user), config: this.getUserConfig(plugin, userData) }))
  }

  /**
   * Validate and save a user's settings for a plugin. A running plugin's onUserConfigSave hook can reject them by returning { error }.
   * Password fields left empty keep their saved value; null clears them.
   *
   * @param {PluginEntry} plugin
   * @param {import('../models/User')} user
   * @param {*} configInput
   * @returns {Promise<PluginHookResult & { errors?: string[] }>}
   */
  async saveUserConfig(plugin, user, configInput) {
    const formFields = plugin.manifest.userConfig?.formFields || []
    if (!formFields.length) {
      return { success: false, message: null, errors: ['Plugin has no settings for users'] }
    }

    const userData = await this.getUserData(plugin, user.id)
    const currentConfig = isPlainObject(userData?.config) ? userData.config : {}
    const { values, errors, hiddenFields } = validateFormValues(formFields, configInput, { storedValues: currentConfig })
    if (!errors.length) errors.push(...(await this.checkFormEntityValues(formFields, values, hiddenFields, user)))
    if (errors.length) {
      return { success: false, message: null, errors }
    }

    let hookResult = { success: true, message: null }
    if (typeof plugin.module?.onUserConfigSave === 'function') {
      const contextProps = { ...(await this.getUserContext(plugin, user)), userConfig: this.getUserConfig(plugin, userData) }
      hookResult = await this.callHook(plugin, 'onUserConfigSave', contextProps, [structuredClone(values)])
      if (!hookResult.success) return hookResult
    }

    await this.updateUserData(plugin, user.id, (record) => {
      record.config = { ...(isPlainObject(record.config) ? record.config : {}), ...values }
      record.changed('config', true)
    })
    Logger.info(`[PluginManager] User "${user.username}" saved their settings for plugin "${plugin.manifest.name}"`)
    return hookResult
  }

  /**
   * A user's settings for the running plugins that have settings for users, for their account page.
   * Password values are left out.
   *
   * @param {import('../models/User')} user
   */
  async getUserSettings(user) {
    const plugins = this.loadedPlugins.filter((plugin) => plugin.manifest.userConfig)
    const settings = []
    for (const plugin of plugins) {
      const { config, secretsSet } = redactSecrets(plugin.manifest.userConfig.formFields, this.getUserConfig(plugin, await this.getUserData(plugin, user.id)))
      settings.push({
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        descriptionKey: plugin.manifest.descriptionKey,
        localization: plugin.manifest.localization,
        userConfig: plugin.manifest.userConfig,
        config,
        secretsSet
      })
    }
    return settings
  }

  /**
   * Start the cron tasks of the plugin's scheduled jobs. Jobs run in server time.
   *
   * @param {PluginEntry} plugin
   */
  scheduleJobs(plugin) {
    for (const job of plugin.manifest.jobs) {
      const task = cron.schedule(job.schedule, () => {
        if (plugin.runningJobs.has(job.name)) {
          Logger.warn(`[PluginManager] Skipped job "${job.name}" of plugin "${plugin.manifest.name}": it is still running`)
          return
        }
        this.startJob(plugin, job.name, { trigger: 'schedule' }).catch((error) => Logger.error(`[PluginManager] Job "${job.name}" of plugin "${plugin.manifest.name}" failed`, error))
      })
      plugin.jobTasks.push(task)
    }
  }

  /**
   * @param {PluginEntry} plugin
   */
  stopJobs(plugin) {
    for (const task of plugin.jobTasks.splice(0)) {
      task.stop()
      cron.getTasks().delete(task.options.name)
    }
  }

  /**
   * Run a scheduled job of a running plugin now. Returns once the run has started.
   *
   * @param {PluginEntry} plugin
   * @param {string} jobName
   * @param {Object} options
   * @param {'schedule'|'manual'} options.trigger
   * @param {import('../models/User')} [options.user] who started a manual run
   * @returns {Promise<PluginJobState>} the finished run
   * @throws {PluginError} synchronously: 404 for an unknown job, 409 when the plugin is not running or the job is running
   */
  startJob(plugin, jobName, { trigger, user = null }) {
    const job = plugin.manifest.jobs.find((j) => j.name === jobName)
    if (!job) throw new PluginError(404, 'Job not found')
    if (plugin.status !== 'running') throw new PluginError(409, 'The plugin is not running')
    if (plugin.runningJobs.has(job.name)) throw new PluginError(409, 'The job is already running')

    /** @type {PluginJobState} */
    const state = { startedAt: Date.now(), finishedAt: null, durationMs: null, trigger, success: null, message: null }
    plugin.runningJobs.set(job.name, state)
    Logger.info(`[PluginManager] Running job "${job.name}" of plugin "${plugin.manifest.name}"${user ? ` for user "${user.username}"` : ''}`)
    this.notifyJobChanged(plugin, job)
    return this.finishJob(plugin, job, state)
  }

  /**
   * @param {PluginEntry} plugin
   * @param {PluginJob} job
   * @param {PluginJobState} state the running state, completed in place
   * @returns {Promise<PluginJobState>}
   */
  async finishJob(plugin, job, state) {
    const runId = plugin.runId
    try {
      const result = await this.callHook(plugin, 'onJob', {}, [job.name], { timeoutMs: this.jobTimeoutMs })
      state.finishedAt = Date.now()
      state.durationMs = state.finishedAt - state.startedAt
      state.success = result.success
      state.message = result.message || (result.timedOut ? `Timed out after ${formatDuration(this.jobTimeoutMs)}` : result.threw ? 'The job threw an error, see the server log' : null)
      if (plugin.runId === runId && plugin.instance) {
        const jobNames = plugin.manifest.jobs.map((j) => j.name)
        const jobState = Object.fromEntries(Object.entries(isPlainObject(plugin.instance.jobState) ? plugin.instance.jobState : {}).filter(([name]) => jobNames.includes(name)))
        plugin.instance.jobState = { ...jobState, [job.name]: state }
        plugin.instance.changed('jobState', true)
        await plugin.instance.save()
      }
    } finally {
      plugin.runningJobs.delete(job.name)
      this.notifyJobChanged(plugin, job)
    }
    Logger.info(`[PluginManager] Job "${job.name}" of plugin "${plugin.manifest.name}" ${state.success ? 'finished' : 'failed'} after ${state.durationMs} ms${state.message ? `: ${state.message}` : ''}`)
    return state
  }

  /**
   * @param {PluginEntry} plugin
   * @param {PluginJob} job
   * @returns {PluginJob & { isRunning: boolean, lastRun: PluginJobState|null, runningSince: number|null }}
   */
  getJobJSON(plugin, job) {
    const running = plugin.runningJobs.get(job.name)
    const lastRun = isPlainObject(plugin.instance?.jobState) ? plugin.instance.jobState[job.name] || null : null
    return { ...job, isRunning: !!running, runningSince: running?.startedAt || null, lastRun }
  }

  /**
   * Tell admins that a job started or finished, so plugin pages can show it
   *
   * @param {PluginEntry} plugin
   * @param {PluginJob} job
   */
  notifyJobChanged(plugin, job) {
    SocketAuthority.adminEmitter('plugin_job_updated', { pluginId: plugin.manifest.id, job: this.getJobJSON(plugin, job) })
  }

  /**
   * Find the route of a plugin that matches a request. Routes are matched in the order of the manifest.
   *
   * @param {PluginEntry} plugin
   * @param {string} method
   * @param {string} path the path after /api/plugins/{id}/routes, still URL encoded
   * @returns {{ route: PluginRoute, params: Object<string, string> }|null}
   */
  matchRoute(plugin, method, path) {
    let requestPath = path || '/'
    if (requestPath.length > 1 && requestPath.endsWith('/')) requestPath = requestPath.slice(0, -1)
    const requestSegments = requestPath.split('/').slice(1)
    for (const route of plugin.manifest.routes) {
      if (route.method !== method) continue
      const routeSegments = route.path.split('/').slice(1)
      if (routeSegments.length !== requestSegments.length) continue
      /** @type {Object<string, string>} */
      const params = {}
      const isMatch = routeSegments.every((routeSegment, index) => {
        let segment
        try {
          segment = decodeURIComponent(requestSegments[index])
        } catch {
          return false
        }
        if (routeSegment.startsWith(':')) {
          if (!segment) return false
          params[routeSegment.slice(1)] = segment
          return true
        }
        return routeSegment === segment
      })
      if (isMatch) return { route, params }
    }
    return null
  }

  /**
   * @param {import('../models/User')} user
   * @param {PluginRoute} route
   * @returns {boolean}
   */
  checkUserCanUseRoute(user, route) {
    if (route.access === 'root') return user.isRoot
    if (route.access === 'admin') return user.isAdminOrUp
    return true
  }

  /**
   * Handle a request to an API route of a plugin with its onRequest hook
   *
   * @param {PluginEntry} plugin
   * @param {PluginRoute} route
   * @param {import('../models/User')} user
   * @param {PluginRouteRequest} request
   * @returns {Promise<{ status: number, json: string|null } | { status: number, error: string }>}
   */
  async handleRequest(plugin, route, user, request) {
    const result = await this.runHook(plugin, 'onRequest', await this.getUserContext(plugin, user), [request])
    if (!result.ok) {
      return result.timedOut ? { status: 504, error: 'The plugin took too long to respond' } : { status: 500, error: 'Plugin route failed' }
    }
    const response = normalizeRouteResponse(result.value)
    if (response.error) {
      Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" returned an invalid response for ${route.method} ${route.path}: ${response.error}`)
      return { status: 500, error: 'Plugin route returned an invalid response' }
    }
    return { status: response.status, json: response.json }
  }

  /**
   * @param {PluginEntry} plugin
   * @param {import('../utils/pluginManifest').PluginMetadataProvider} provider
   * @returns {string} the provider id used in metadata searches, e.g. "plugin-{pluginId}-{providerName}"
   */
  getMetadataProviderSlug(plugin, provider) {
    return `${METADATA_PROVIDER_PREFIX}${plugin.manifest.id}-${provider.name}`
  }

  /**
   * @param {string} [mediaType]
   * @returns {{ value: string, text: string }[]} metadata providers of running plugins
   */
  getMetadataProviders(mediaType = 'book') {
    return this.loadedPlugins.flatMap((plugin) => plugin.manifest.metadataProviders.filter((provider) => provider.mediaType === mediaType).map((provider) => ({ value: this.getMetadataProviderSlug(plugin, provider), text: provider.label })))
  }

  /**
   * @param {string} slug
   * @returns {boolean} the slug is the id of a plugin metadata provider, running or not
   */
  isMetadataProviderSlug(slug) {
    return typeof slug === 'string' && slug.startsWith(METADATA_PROVIDER_PREFIX)
  }

  /**
   * @param {string} slug
   * @returns {{ plugin: PluginEntry, provider: import('../utils/pluginManifest').PluginMetadataProvider }|null} the provider, if its plugin is running
   */
  getMetadataProvider(slug) {
    if (!this.isMetadataProviderSlug(slug)) return null
    const rest = slug.slice(METADATA_PROVIDER_PREFIX.length)
    const plugin = this.getLoadedPlugin(rest.slice(0, 36))
    const provider = plugin && rest[36] === '-' ? plugin.manifest.metadataProviders.find((p) => p.name === rest.slice(37)) : null
    return provider ? { plugin, provider } : null
  }

  /**
   * Search a plugin metadata provider for books
   *
   * @param {string} slug
   * @param {{ title: string, author?: string|null, isbn?: string|null, asin?: string|null }} query
   * @param {Object} [options]
   * @param {number} [options.timeoutMs]
   * @returns {Promise<Object[]>} matches in the format of custom metadata providers. Empty when the search fails.
   */
  async searchMetadata(slug, query, { timeoutMs = this.hookTimeoutMs } = {}) {
    const found = this.getMetadataProvider(slug)
    if (!found) {
      Logger.warn(`[PluginManager] Metadata provider "${slug}" is not available. Is its plugin running?`)
      return []
    }
    const { plugin, provider } = found
    // Only text reaches the plugin. The cover search passes its options where the ISBN goes.
    const toText = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
    const searchQuery = { title: toText(query.title) || '', author: toText(query.author), isbn: toText(query.isbn), asin: toText(query.asin), mediaType: provider.mediaType }
    const result = await this.runHook(plugin, 'onMetadataSearch', {}, [provider.name, searchQuery], { timeoutMs })
    if (!result.ok) return []
    const { matches, error } = normalizeMetadataMatches(result.value)
    if (error) Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" metadata provider "${provider.name}": ${error}`)
    return matches
  }

  /**
   * Plugin data for the plugins config page (admin only). Password values are left out.
   *
   * @param {PluginEntry} plugin
   */
  toJSONForAdmin(plugin) {
    const { manifest, instance } = plugin
    const { config, secretsSet } = redactSecrets(manifest?.config?.formFields, instance?.config ?? null)
    return {
      id: manifest?.id || null,
      dirname: plugin.dirname,
      path: plugin.path,
      name: manifest?.name || plugin.dirname,
      version: manifest?.version || null,
      description: manifest?.description || null,
      owner: manifest?.owner || null,
      repositoryUrl: manifest?.repositoryUrl || null,
      documentationUrl: manifest?.documentationUrl || null,
      apiVersion: manifest ? manifest.apiVersion : null,
      status: plugin.status,
      isLoaded: this.isLoaded(plugin),
      isDev: plugin.isDev,
      error: plugin.error,
      hash: plugin.hash,
      wasApproved: !!instance?.approvedHash,
      isEnabled: !!instance?.isEnabled,
      hasRecord: !!instance,
      source: instance?.source || null,
      manifest,
      config,
      secretsSet,
      jobs: manifest ? manifest.jobs.map((job) => this.getJobJSON(plugin, job)) : [],
      metadataProviders: manifest && this.isLoaded(plugin) ? manifest.metadataProviders.map((provider) => ({ ...provider, id: this.getMetadataProviderSlug(plugin, provider) })) : []
    }
  }

  /**
   * @param {Object<string, Object<string, string>>|null} localization
   * @param {string|null} language language code of the client, e.g. "de" or "pt-br"
   * @returns {Object<string, string>} the plugin's strings in the language, falling back to the language without region
   */
  getStrings(localization, language) {
    if (!localization || typeof language !== 'string') return {}
    const code = language.toLowerCase()
    const baseCode = code.split('-')[0]
    const stringsFor = (languageCode) => (Object.prototype.hasOwnProperty.call(localization, languageCode) ? localization[languageCode] : {})
    return { ...(baseCode !== code ? stringsFor(baseCode) : {}), ...stringsFor(code) }
  }

  /**
   * Running plugins with extensions the user can use or settings for users. Sent to clients on login/authorize.
   * Plugin config is never included.
   *
   * @param {import('../models/User')} user
   * @param {Object} [options]
   * @param {string|null} [options.language] language code of the client, to include the plugin's translated strings
   */
  getPluginsForUser(user, { language = null } = {}) {
    return this.loadedPlugins
      .map((plugin) => ({
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        strings: this.getStrings(plugin.manifest.localization, language),
        hasUserConfig: !!plugin.manifest.userConfig,
        extensions: plugin.manifest.extensions
          .filter((ext) => this.checkUserCanUseExtension(user, ext))
          .map((ext) => ({
            name: ext.name,
            target: ext.target,
            label: ext.label,
            labelKey: ext.labelKey,
            prompt: ext.prompt
          }))
      }))
      .filter((plugin) => plugin.extensions.length || plugin.hasUserConfig)
  }
}
module.exports = new PluginManager()
