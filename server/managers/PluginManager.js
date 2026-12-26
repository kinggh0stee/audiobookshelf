const Path = require('path')
const { setImmediate } = require('timers')
const semver = require('semver')

const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const ServerEvents = require('../ServerEvents')
const TaskManager = require('./TaskManager')
const ShareManager = require('./ShareManager')
const RssFeedManager = require('./RssFeedManager')
const { version: serverVersion } = require('../../package.json')
const { isSameOrSubPath } = require('../utils/fileUtils')
const { validatePluginManifest, validateFormValues, getDefaultFormValues, redactSecrets } = require('../utils/pluginManifest')
const { hashPluginFolder, clearRequireCache } = require('../utils/pluginFiles')
const { createPluginApiV1 } = require('../utils/pluginApi')
const { redactUrlQuery } = require('../utils/pluginUrls')

/** A plugin init that takes longer than this is marked as failed so the server can start */
const DEFAULT_INIT_TIMEOUT_MS = 30000
/** onAction and onConfigSave fail after this long, so requests do not hang */
const DEFAULT_HOOK_TIMEOUT_MS = 30000
/** Stopping a plugin goes on after this long even if its shutdown hook has not finished */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000

/** Prefix of temporary folders in the plugins folder. Folders starting with "." are not loaded as plugins. */
const INSTALL_TEMP_PREFIX = '.install-'
const BACKUP_TEMP_PREFIX = '.backup-'
const DOWNLOAD_TEMP_PREFIX = '.download-'

/**
 * @typedef {import('../utils/pluginManifest').PluginManifest} PluginManifest
 * @typedef {import('../utils/pluginManifest').PluginExtension} PluginExtension
 *
 * @typedef PluginModule
 * @property {(context: PluginContext) => Promise<void>|void} init Called when the plugin starts
 * @property {(context: PluginContext) => Promise<void>|void} [shutdown] Called when the plugin stops: disabled, reloaded, updated, uninstalled or on server shutdown
 * @property {(context: PluginActionContext, actionName: string, target: string, data: Object<string, *>) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onAction]
 * @property {(context: PluginContext, config: Object<string, *>) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onConfigSave]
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
 * @property {Promise<void>} [storageQueue]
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

/** An error with an HTTP status, for errors the API returns to the client */
class PluginError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message)
    this.status = status
  }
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

/**
 * Move the installed version of a plugin to another name in the plugins folder, completely or not at all.
 * When a rename is refused, fs.move copies the folder and then deletes the original. Windows refuses it while a
 * program has one of the files open, and the delete then stops at that file, with other files already gone.
 *
 * @param {string} fromPath
 * @param {string} toPath
 */
async function moveInstalledVersion(fromPath, toPath) {
  // On Windows this waits up to a minute for open files (graceful-fs)
  if (process.platform === 'win32') await fs.rename(fromPath, toPath)
  else await fs.move(fromPath, toPath)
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
    /** Starting, stopping, installing and removing plugins happen one at a time */
    this.lifecycleQueue = Promise.resolve()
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
   * @param {number} [options.hookTimeoutMs] How long onAction and onConfigSave can take
   * @param {number} [options.shutdownTimeoutMs] How long each plugin shutdown can take
   */
  init({ podcastManager = null, pluginsPath = null, devPluginsPath, enabled = process.env.ALLOW_PLUGINS === '1', initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS, hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS, shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS } = {}) {
    return this.runExclusive(async () => {
      await this.stopAll()
      this.enabled = !!enabled
      this.plugins = []
      this.loadError = null
      this.initTimeoutMs = initTimeoutMs
      this.hookTimeoutMs = hookTimeoutMs
      this.shutdownTimeoutMs = shutdownTimeoutMs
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

  /** Remove folders left in the plugins folder by an install that did not finish */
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

  /** Check the plugin folders then find, check and start the plugins in them */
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
      runId: 0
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
      for (const hook of ['shutdown', 'onAction', 'onConfigSave']) {
        if (pluginModule[hook] !== undefined && typeof pluginModule[hook] !== 'function') {
          throw new Error(`"${hook}" exported by index.js must be a function`)
        }
      }
      if (manifest.extensions.length && typeof pluginModule.onAction !== 'function') {
        throw new Error('index.js must export an "onAction" function when the manifest has extensions')
      }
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
      await withTimeout(initPromise, this.initTimeoutMs, `timed out after ${this.initTimeoutMs / 1000} seconds`)
      plugin.status = 'running'
      Logger.info(`[PluginManager] Started plugin "${manifest.name}" v${manifest.version}${plugin.isDev ? ' (development)' : ''}`)
    } catch (error) {
      plugin.status = 'failed'
      plugin.error = `init failed: ${error?.message || error}`
      Logger.error(`[PluginManager] Plugin "${manifest.name}" init failed`, error)
      await this.cleanUp(plugin)
    }
  }

  /**
   * Call the plugin shutdown hook, then remove its event handlers and unload its code.
   * The caller sets the status.
   *
   * @param {PluginEntry} plugin
   */
  async stop(plugin) {
    if (plugin.status === 'running' && typeof plugin.module?.shutdown === 'function') {
      try {
        const shutdownPromise = Promise.resolve().then(() => plugin.module.shutdown(this.getContext(plugin)))
        await withTimeout(shutdownPromise, this.shutdownTimeoutMs, `timed out after ${this.shutdownTimeoutMs / 1000} seconds`)
      } catch (error) {
        Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" shutdown failed`, error)
      }
    }
    if (plugin.status === 'running' || plugin.status === 'starting') {
      Logger.info(`[PluginManager] Stopped plugin "${plugin.manifest.name}"`)
    }
    await this.cleanUp(plugin)
  }

  /** @param {PluginEntry} plugin */
  async cleanUp(plugin) {
    plugin.runId++
    for (const unsubscribe of plugin.subscriptions.splice(0)) unsubscribe()
    plugin.module = null
    clearRequireCache(await this.getFolderPaths(plugin))
    // Writes the plugin made before it stopped are saved before it can start again and read its storage
    await plugin.storageQueue
  }

  /** Stop all running plugins, e.g. when the server stops. Does not change whether they are enabled. */
  async stopAll() {
    for (const plugin of this.plugins) {
      if (plugin.status !== 'running') continue
      await this.stop(plugin)
      plugin.status = this.getStoppedStatus(plugin)
    }
  }

  /** Stop all plugins, for server shutdown */
  shutdown() {
    return this.runExclusive(() => this.stopAll())
  }

  /**
   * Read the plugin folders again and start the plugins that are approved and enabled.
   * Used by the root user to pick up plugins copied into the plugins folder.
   */
  reloadAll() {
    return this.whileStopped(async () => {})
  }

  /**
   * Stop all plugins, run `fn`, then read the plugin folders again and start the plugins that are approved and
   * enabled, also when `fn` fails. No plugin is started, stopped or installed meanwhile.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  whileStopped(fn) {
    if (!this.enabled) return fn()
    return this.runExclusive(async () => {
      await this.stopAll()
      try {
        return await fn()
      } finally {
        this.plugins = []
        await this.loadAll()
        this.notifyPluginsChanged()
      }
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

  /** @returns {Promise<string>} path of a new empty temporary folder in the plugins folder */
  async createTempFolder() {
    const tempPath = Path.join(this.pluginsPath, `${INSTALL_TEMP_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await fs.ensureDir(tempPath)
    return tempPath
  }

  /** @returns {string} path for a temporary download in the plugins folder */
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
      // An update does not turn on a plugin that the root user approved and then disabled
      const isEnabled = !(existing && previousRecord?.approvedHash && !previousRecord.isEnabled)

      /** Read the installed version again and start it if it was running */
      const bringBackExisting = async () => {
        const restored = await this.discover({ basePath: Path.dirname(existing.path), dirname: Path.basename(existing.path), isDev: false })
        this.plugins.push(restored)
        if (wasRunning && this.canStart(restored)) await this.start(restored)
        this.notifyPluginsChanged()
      }

      let backupPath = null
      if (existing) {
        await this.stop(existing)
        this.plugins = this.plugins.filter((p) => p !== existing)
        const newBackupPath = Path.join(this.pluginsPath, `${BACKUP_TEMP_PREFIX}${existing.dirname}-${Date.now()}`)
        try {
          await moveInstalledVersion(existing.path, newBackupPath)
          backupPath = newBackupPath
        } catch (error) {
          // For example a file that is open on Windows, or a folder the server cannot write
          Logger.error(`[PluginManager] Failed to move the installed version of plugin "${manifest.name}" out of the way`, error)
          await bringBackExisting()
          throw new PluginError(500, `The installed version could not be replaced, so it was kept: ${error.message}`)
        }
      }

      // Each step is tried even if one before it fails, so the installed version comes back if that is possible at all
      const restorePrevious = async () => {
        try {
          await fs.remove(targetPath)
          if (backupPath) await fs.move(backupPath, targetPath)
        } catch (error) {
          Logger.error(`[PluginManager] Failed to put the installed version of plugin "${manifest.name}" back.${backupPath ? ` Its files are in "${backupPath}": move them to "${targetPath}" and reload the plugins.` : ''}`, error)
        }
        try {
          const record = await Database.pluginModel.findByPk(manifest.id)
          if (record && previousValues) {
            record.set(previousValues)
            await record.save()
          } else if (record) {
            await record.destroy()
          }
        } catch (error) {
          Logger.error(`[PluginManager] Failed to put the database record of plugin "${manifest.name}" back`, error)
        }
        if (existing) await bringBackExisting()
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
        await this.saveRecord(plugin, { isEnabled, approvedHash: plugin.hash, source })
        plugin.status = 'disabled'
        if (isEnabled) await this.start(plugin)
      }

      if (plugin.status === 'failed' && existing) {
        const error = plugin.error
        await this.cleanUp(plugin)
        await restorePrevious()
        throw new PluginError(400, `Version ${manifest.version} of "${manifest.name}" failed to start, so the installed version was put back. ${error}`)
      }

      this.plugins.push(plugin)
      if (backupPath) {
        await fs.remove(backupPath).catch((error) => Logger.error(`[PluginManager] Failed to remove "${backupPath}"`, error))
      }
      Logger.info(`[PluginManager] ${existing ? 'Updated' : 'Installed'} plugin "${manifest.name}" v${manifest.version}${source ? ` from "${source.repositoryName}"` : ''}`)
      this.notifyPluginsChanged()

      let message = null
      if (!isEnabled) {
        message = `"${manifest.name}" was updated to v${manifest.version}. It is still disabled: enable it to start it.`
      } else if (plugin.status !== 'running') {
        message = `The plugin was installed but failed to start: ${plugin.error}`
      }
      return {
        plugin,
        message
      }
    })
  }

  /** Tell clients that plugins changed, so they load the plugin extensions again */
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
   * @param {import('../models/User')} user
   * @param {PluginExtension} extension
   * @returns {boolean}
   */
  checkUserCanUseExtension(user, extension) {
    if (!extension.restrictToAccountTypes) return true
    return extension.restrictToAccountTypes.includes(user.type)
  }

  /**
   * Call a plugin hook, isolating errors thrown by the plugin
   *
   * @param {PluginEntry} plugin
   * @param {'onAction'|'onConfigSave'} hookName
   * @param {any[]} args
   * @returns {Promise<PluginHookResult>}
   */
  async callHook(plugin, hookName, args) {
    try {
      const hookPromise = Promise.resolve().then(() => plugin.module[hookName](...args))
      const result = await withTimeout(hookPromise, this.hookTimeoutMs, `${hookName} timed out after ${this.hookTimeoutMs / 1000} seconds`)
      if (isPlainObject(result) && result.error) {
        return { success: false, message: String(result.error) }
      }
      return {
        success: true,
        message: isPlainObject(result) && typeof result.message === 'string' ? result.message : null
      }
    } catch (error) {
      if (error instanceof TimeoutError) {
        Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" ${error.message}`)
        return { success: false, message: null, threw: true, timedOut: true }
      }
      Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" ${hookName} threw an error`, error)
      return { success: false, message: null, threw: true, timedOut: false }
    }
  }

  /**
   * Run a plugin extension action. Caller is responsible for checking the user can use the extension.
   *
   * @param {PluginEntry} plugin
   * @param {PluginExtension} extension
   * @param {PluginActionContextProps} actionContext
   * @param {*} formData Values from the extension prompt
   * @returns {Promise<PluginHookResult & { errors?: string[] }>}
   */
  async runAction(plugin, extension, actionContext, formData) {
    const { values, errors } = validateFormValues(extension.prompt?.formFields || [], formData)
    if (errors.length) {
      return { success: false, message: null, errors }
    }

    Logger.info(`[PluginManager] User "${actionContext.user.username}" running action "${extension.name}" of plugin "${plugin.manifest.name}"`)
    let hookContext = actionContext
    if (plugin.manifest.apiVersion >= 1) {
      // The stable API passes plain JSON, not database models
      hookContext = {
        user: { id: actionContext.user.id, username: actionContext.user.username, type: actionContext.user.type },
        libraryItem: actionContext.libraryItem ? actionContext.libraryItem.toOldJSONExpanded() : null
      }
    }
    return this.callHook(plugin, 'onAction', [this.getContext(plugin, hookContext), extension.name, extension.target, values])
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
    if (!formFields.length) {
      return { success: false, message: null, errors: ['Plugin has no config'] }
    }
    if (!plugin.instance) {
      return { success: false, message: null, errors: ['Enable the plugin before changing its settings'] }
    }

    const currentConfig = isPlainObject(plugin.instance.config) ? plugin.instance.config : {}
    const { values, errors } = validateFormValues(formFields, configInput, { storedValues: currentConfig })
    if (errors.length) {
      return { success: false, message: null, errors }
    }

    let hookResult = { success: true, message: null }
    if (plugin.status === 'running' && typeof plugin.module.onConfigSave === 'function') {
      hookResult = await this.callHook(plugin, 'onConfigSave', [this.getContext(plugin), values])
      if (!hookResult.success) return hookResult
    }

    plugin.instance.config = { ...currentConfig, ...values }
    await plugin.instance.save()
    Logger.info(`[PluginManager] Saved config for plugin "${plugin.manifest.name}"`)
    return hookResult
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
      // The link of the repository can have an access token in it
      source: instance?.source ? { ...instance.source, ...(instance.source.repositoryUrl ? { repositoryUrl: redactUrlQuery(instance.source.repositoryUrl) } : {}) } : null,
      manifest,
      config,
      secretsSet
    }
  }

  /**
   * Extensions the user can use, grouped by plugin. Sent to clients on login/authorize.
   * Plugin config is never included.
   *
   * @param {import('../models/User')} user
   */
  getPluginsForUser(user) {
    return this.loadedPlugins
      .map((plugin) => ({
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        version: plugin.manifest.version,
        extensions: plugin.manifest.extensions
          .filter((ext) => this.checkUserCanUseExtension(user, ext))
          .map((ext) => ({
            name: ext.name,
            target: ext.target,
            label: ext.label,
            prompt: ext.prompt
          }))
      }))
      .filter((plugin) => plugin.extensions.length)
  }
}
module.exports = new PluginManager()
