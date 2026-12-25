const Path = require('path')
const semver = require('semver')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const ServerEvents = require('../ServerEvents')
const { version: serverVersion } = require('../../package.json')
const { isSameOrSubPath } = require('../utils/fileUtils')
const { validatePluginManifest, getDefaultFormValues, redactSecrets, EXTENSION_TARGETS, PANEL_EXTENSION_TARGETS, FORM_FIELD_TYPES } = require('../utils/pluginManifest')
const { hashPluginFolderWithContent, clearRequireCache } = require('../utils/pluginFiles')
const { verifyPluginSignature, getKeyId } = require('../utils/pluginSignature')
const { PluginError } = require('../utils/pluginError')
const { redactUrlQuery } = require('../utils/pluginUrls')
const { PluginHookError } = require('../utils/pluginProcess')
const { PluginLogs, formatLogArgs } = require('../utils/pluginLogs')
const { PAGE_BLOCK_TYPES } = require('../utils/pluginResults')
const { resolveUiFile } = require('../utils/pluginFrames')
const { OPTIONAL_HOOKS, HOOK_NAMES, INSTALL_TEMP_PREFIX, BACKUP_TEMP_PREFIX, DOWNLOAD_TEMP_PREFIX, isPlainObject, realpathOrResolve, formatDuration, withTimeout } = require('./pluginManager/shared')

/** A plugin init that takes longer than this is marked as failed so the server can start */
const DEFAULT_INIT_TIMEOUT_MS = 30000
/** Hooks run for a request (onAction, onConfigSave, onRequest, onPanel...) fail after this long, so requests do not hang */
const DEFAULT_HOOK_TIMEOUT_MS = 30000
/** Stopping a plugin goes on after this long even if its shutdown hook has not finished */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10000
/** A scheduled job that takes longer than this is recorded as failed */
const DEFAULT_JOB_TIMEOUT_MS = 60 * 60 * 1000

/** How often a plugin process is pinged */
const DEFAULT_PING_INTERVAL_MS = 10000
/** A plugin process that has not answered a ping for this long is restarted */
const DEFAULT_UNRESPONSIVE_TIMEOUT_MS = 60000
/** Wait before each restart of a plugin process that crashed. It is not restarted after more crashes in CRASH_WINDOW_MS. */
const DEFAULT_RESTART_DELAYS_MS = [1000, 5000, 15000, 30000, 60000]
/** Heap size limit of each plugin process, env PLUGIN_MEMORY_LIMIT_MB */
const DEFAULT_PROCESS_MEMORY_MB = 512
/** Development plugins reload once their files have not changed for this long */
const DEFAULT_DEV_RELOAD_DELAY_MS = 500
/**
 * Version of the format of the extensions, panels and pages that clients get. It changes only when
 * the format changes so that clients written for the old format cannot show it. New extension
 * targets, page block types and form field types do not change it: clients skip the ones they do not know.
 */
const CLIENT_FORMAT_VERSION = 1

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
 * @property {(context: PluginContext, pageName: string, request: { language: string|null }) => Promise<Object>|Object} [onPage] Content of a page of the plugin
 * @property {(context: PluginContext, pageName: string, actionName: string, data: Object<string, *>) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onPageAction] Runs an action on a page: a form, a button or a row action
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
 * @typedef {'running'|'starting'|'restarting'|'disabled'|'awaitingApproval'|'failed'} PluginStatus
 *
 * @typedef PluginClientCapabilities What plugins can add to clients on this server
 * @property {number} version version of the format of extensions, panels and pages (CLIENT_FORMAT_VERSION)
 * @property {string[]} extensionTargets where plugin extensions can be shown
 * @property {string[]} panelTargets the extension targets that are panels, with content from GET /api/plugins/:id/panels/:extension
 * @property {string[]} pageBlockTypes blocks plugin pages can have
 * @property {string[]} formFieldTypes fields that prompts, settings forms and page forms can have
 *
 * @typedef PluginEntry
 * @property {string} dirname Folder name in the plugins directory
 * @property {string} path Absolute path to the plugin folder
 * @property {boolean} isDev In the development plugins folder (DEV_PLUGINS_PATH): runs without approval
 * @property {PluginManifest|null} manifest
 * @property {PluginModule|null} module Set while a plugin that runs inside the server is starting or running
 * @property {PluginProcess|null} process Set while a plugin that runs in its own process is starting or running
 * @property {Set<string>} hooks names of the hooks index.js exports, while the plugin is starting or running
 * @property {import('../models/Plugin')|null} instance The plugin's db record
 * @property {string|null} hash Hash of the plugin files, compared with the approved hash
 * @property {string|null} contentHash Hash of the plugin files without signature.json, which the author signs
 * @property {import('../utils/pluginSignature').PluginSignature|null} signature The author's signature of the files. null for development plugins.
 * @property {PluginStatus} status
 * @property {string|null} error Why the plugin is not running
 * @property {(() => void)[]} subscriptions Unsubscribe functions of the plugin's server event handlers
 * @property {number} runId Changes every time the plugin starts or stops, so handlers from an earlier run stop
 * @property {import('../libs/nodeCron/scheduled-task')[]} jobTasks Scheduled tasks of the plugin's jobs, while it runs
 * @property {Map<string, PluginJobState>} runningJobs Jobs that are running, by name
 * @property {Set<AbortController>} hookControllers Abort the signals of hooks that are running when the plugin stops
 * @property {number[]} crashTimes when the plugin process crashed, in the last CRASH_WINDOW_MS
 * @property {NodeJS.Timeout|null} restartTimer restarts the plugin after its process crashed
 *
 * @typedef PluginHookResult
 * @property {boolean} success
 * @property {string|null} message Message from the plugin to show the user
 * @property {boolean} [threw] True if the plugin hook threw or timed out
 * @property {boolean} [timedOut]
 */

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
    this.pingIntervalMs = DEFAULT_PING_INTERVAL_MS
    this.unresponsiveTimeoutMs = DEFAULT_UNRESPONSIVE_TIMEOUT_MS
    this.restartDelaysMs = DEFAULT_RESTART_DELAYS_MS
    this.processMemoryMb = DEFAULT_PROCESS_MEMORY_MB
    /** Node's permission model limits what plugin processes can read and write */
    this.hasPermissionModel = false
    /** Without the permission model, still run plugins that should be isolated (env ALLOW_UNSANDBOXED_PLUGINS=1) */
    this.allowUnsandboxed = false
    /** Starting, stopping, installing and removing plugins happen one at a time */
    this.lifecycleQueue = Promise.resolve()
    /** @type {Map<string, Promise<void>>} Writes to each plugin storage and each user's plugin data happen one at a time */
    this.storageQueues = new Map()
    /** @type {PluginDevWatcher|null} Reloads development plugins when their files change */
    this.devWatcher = null
    /** Recent log lines of each plugin, by plugin id. Admins who have a plugin's page open get new lines live. */
    this.logs = new PluginLogs()
    this.logs.onEntry((pluginId, entry) => SocketAuthority.pluginLogEmitter(pluginId, entry))
  }

  /**
   * Write a message about a plugin to the server log and to the plugin's log
   *
   * @param {PluginEntry|PluginManifest} target the plugin, or its manifest
   * @param {'debug'|'info'|'warn'|'error'} level
   * @param {string} message
   * @param {*} [details] e.g. an error, written after the message
   */
  logPlugin(target, level, message, details) {
    if (details === undefined) Logger[level](`[PluginManager] ${message}`)
    else Logger[level](`[PluginManager] ${message}`, details)
    const pluginId = target && 'dirname' in target ? target.manifest?.id : target?.id
    this.logs.add(pluginId, level, details === undefined ? message : formatLogArgs([message, details]), 'server')
  }

  /**
   * Write a message from a plugin to the server log and to the plugin's log
   *
   * @param {PluginEntry} plugin
   * @param {'debug'|'info'|'warn'|'error'} level
   * @param {any[]} args what the plugin logged
   */
  logFromPlugin(plugin, level, args) {
    const logLevel = ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info'
    Logger[logLevel](`[Plugin:${plugin.manifest.name}]`, ...args)
    this.logs.add(plugin.manifest.id, logLevel, formatLogArgs(args), 'plugin')
  }

  get PluginError() {
    return PluginError
  }

  /** @returns {readonly string[]} server events plugins can subscribe to */
  get eventNames() {
    return ServerEvents.eventNames
  }

  /** @returns {string[]} the hooks a plugin can export from index.js */
  get hookNames() {
    return [...HOOK_NAMES]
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
   * @param {number} [options.pingIntervalMs] How often plugin processes are pinged
   * @param {number} [options.unresponsiveTimeoutMs] A plugin process that does not answer pings for this long is restarted
   * @param {number[]} [options.restartDelaysMs] Wait before each restart of a plugin process that crashed
   * @param {number} [options.processMemoryMb] Heap size limit of each plugin process. Defaults to env PLUGIN_MEMORY_LIMIT_MB or 512.
   * @param {boolean} [options.allowUnsandboxed] Run plugins that should be isolated when this server cannot isolate them. Defaults to env ALLOW_UNSANDBOXED_PLUGINS=1.
   * @param {boolean} [options.watchDevPlugins] Reload development plugins when their files change
   * @param {number} [options.devReloadDelayMs] Wait for changes to stop for this long before reloading development plugins
   */
  init({
    podcastManager = null,
    pluginsPath = null,
    devPluginsPath,
    enabled = process.env.ALLOW_PLUGINS === '1',
    initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
    hookTimeoutMs = DEFAULT_HOOK_TIMEOUT_MS,
    shutdownTimeoutMs = DEFAULT_SHUTDOWN_TIMEOUT_MS,
    jobTimeoutMs = DEFAULT_JOB_TIMEOUT_MS,
    pingIntervalMs = DEFAULT_PING_INTERVAL_MS,
    unresponsiveTimeoutMs = DEFAULT_UNRESPONSIVE_TIMEOUT_MS,
    restartDelaysMs = DEFAULT_RESTART_DELAYS_MS,
    processMemoryMb = Number(process.env.PLUGIN_MEMORY_LIMIT_MB) || DEFAULT_PROCESS_MEMORY_MB,
    allowUnsandboxed = process.env.ALLOW_UNSANDBOXED_PLUGINS === '1',
    watchDevPlugins = true,
    devReloadDelayMs = DEFAULT_DEV_RELOAD_DELAY_MS
  } = {}) {
    return this.runExclusive(async () => {
      this.stopDevWatcher()
      await this.stopAll()
      this.logs.clearAll()
      this.enabled = !!enabled
      this.plugins = []
      this.loadError = null
      this.initTimeoutMs = initTimeoutMs
      this.hookTimeoutMs = hookTimeoutMs
      this.shutdownTimeoutMs = shutdownTimeoutMs
      this.jobTimeoutMs = jobTimeoutMs
      this.pingIntervalMs = pingIntervalMs
      this.unresponsiveTimeoutMs = unresponsiveTimeoutMs
      this.restartDelaysMs = restartDelaysMs
      this.processMemoryMb = processMemoryMb
      this.hasPermissionModel = !!this.getPermissionFlag()
      this.allowUnsandboxed = !!allowUnsandboxed
      if (!this.enabled) {
        Logger.debug('[PluginManager] Plugins are not enabled (set ALLOW_PLUGINS=1 to enable)')
        return
      }

      this.podcastManager = podcastManager
      this.pluginsPath = pluginsPath || this.getDefaultPluginsPath()
      const devPath = devPluginsPath === undefined ? this.getDevPluginsPath() : devPluginsPath
      this.devPluginsPath = devPath ? Path.resolve(devPath) : null
      Logger.info(`[PluginManager] Plugins are enabled. Loading plugins from "${this.pluginsPath}"${this.devPluginsPath ? ` and development plugins from "${this.devPluginsPath}"` : ''}`)
      if (!this.hasPermissionModel) {
        if (this.allowUnsandboxed) Logger.warn('[PluginManager] Node.js permission model is not available, and ALLOW_UNSANDBOXED_PLUGINS is set: plugins that run in their own process can do everything the server can')
        else Logger.warn('[PluginManager] Node.js permission model is not available: plugins that need to run isolated will not start')
      }

      try {
        await fs.ensureDir(this.pluginsPath)
      } catch (error) {
        this.loadError = `Failed to create the plugins folder: ${error.message}`
        Logger.error(`[PluginManager] Failed to create plugins directory "${this.pluginsPath}"`, error)
        return
      }

      await this.removeTempFolders()
      await this.loadAll()
      if (this.devPluginsPath && watchDevPlugins && !this.loadError) await this.startDevWatcher(devReloadDelayMs)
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
    // The root user approves these plugins because of the limits, so without them they do not run
    if (this.runsInOwnProcess({ manifest }) && !this.hasPermissionModel && !this.allowUnsandboxed) {
      return 'This server cannot isolate plugins, because it runs from a single-file executable without the Node.js permission model. Run the server with Docker or Node.js instead, or set ALLOW_UNSANDBOXED_PLUGINS=1 to run this plugin with access to everything the server can access.'
    }
    return null
  }

  /**
   * Read a plugin folder: its manifest, the hash of its files and its db record. Does not run any plugin code.
   *
   * @param {{ basePath: string, dirname: string, isDev: boolean, replacing?: PluginEntry }} folder replacing: the entry this one will replace
   * @returns {Promise<PluginEntry>} with status "failed", "awaitingApproval" or "disabled"
   */
  async discover({ basePath, dirname, isDev, replacing = null }) {
    /** @type {PluginEntry} */
    const plugin = {
      dirname,
      path: Path.join(basePath, dirname),
      isDev,
      manifest: null,
      module: null,
      instance: null,
      hash: null,
      contentHash: null,
      signature: null,
      status: 'failed',
      error: null,
      subscriptions: [],
      runId: 0,
      jobTasks: [],
      runningJobs: new Map(),
      hookControllers: new Set(),
      process: null,
      hooks: new Set(),
      crashTimes: [],
      restartTimer: null
    }

    try {
      plugin.manifest = await this.readManifest(plugin.path)
      if (!(await fs.pathExists(Path.join(plugin.path, 'index.js')))) throw new Error('index.js not found')
      for (const page of plugin.manifest.pages) {
        if (page.html && !(await resolveUiFile(plugin.path, page.html))) throw new Error(`The file of page "${page.name}", ui/${page.html}, was not found`)
      }

      const duplicate = this.plugins.find((p) => p !== plugin && p !== replacing && p.manifest?.id === plugin.manifest.id)
      if (duplicate) {
        throw new Error(`A plugin with id "${plugin.manifest.id}" is already in "${duplicate.path}"`)
      }

      const incompatibility = this.getIncompatibility(plugin.manifest)
      if (incompatibility) throw new Error(incompatibility)

      if (!isDev) {
        const hashes = await hashPluginFolderWithContent(plugin.path)
        plugin.hash = hashes.hash
        plugin.contentHash = hashes.contentHash
        // An isolated plugin can read everything in its folder, also what symlinks in it lead to, like the server's database
        if (hashes.outsideLink && this.runsInOwnProcess(plugin)) {
          throw new Error(`"${hashes.outsideLink}" is a symlink to outside the plugin folder. Plugins that run in their own process cannot have these: replace it with a copy of the files.`)
        }
        plugin.signature = await verifyPluginSignature(plugin.path, { id: plugin.manifest.id, version: plugin.manifest.version, ...hashes })
      }
      plugin.instance = await Database.pluginModel.findByPk(plugin.manifest.id)
      plugin.status = this.getStoppedStatus(plugin)
    } catch (error) {
      plugin.status = 'failed'
      plugin.error = error.message
      this.logPlugin(plugin, 'error', `Plugin in "${plugin.path}" cannot be loaded: ${error.message}`)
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
      const exportTypes = this.runsInOwnProcess(plugin) ? await this.loadInOwnProcess(plugin) : await this.loadInServer(plugin)
      if (exportTypes.init !== 'function') {
        throw new Error('index.js must export an "init" function')
      }
      for (const hook of OPTIONAL_HOOKS) {
        if (exportTypes[hook] !== 'undefined' && exportTypes[hook] !== 'function') {
          throw new Error(`"${hook}" exported by index.js must be a function`)
        }
      }
      plugin.hooks = new Set(HOOK_NAMES.filter((hook) => exportTypes[hook] === 'function'))
      const missingHook = this.getMissingHook(manifest, plugin.hooks)
      if (missingHook) throw new Error(missingHook)
    } catch (error) {
      plugin.status = 'failed'
      plugin.error = error.message
      this.logPlugin(plugin, 'error', `Failed to load plugin "${manifest.name}"`, error)
      await this.cleanUp(plugin)
      return
    }

    plugin.status = 'starting'
    try {
      await withTimeout(this.invokeHook(plugin, 'init', {}, []), this.initTimeoutMs, `timed out after ${formatDuration(this.initTimeoutMs)}`)
      plugin.status = 'running'
      this.scheduleJobs(plugin)
      this.logPlugin(plugin, 'info', `Started plugin "${manifest.name}" v${manifest.version}${plugin.isDev ? ' (development)' : ''}${plugin.process ? ` in its own process (pid ${plugin.process.pid})` : ''}`)
    } catch (error) {
      plugin.status = 'failed'
      plugin.error = `init failed: ${error?.message || error}`
      this.logPlugin(plugin, 'error', `Plugin "${manifest.name}" init failed`, error instanceof PluginHookError ? error.remoteStack || error.message : error)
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
    // No new job runs while the plugin shuts down
    this.stopJobs(plugin)
    if (plugin.status === 'running' && plugin.hooks.has('shutdown')) {
      try {
        await withTimeout(this.invokeHook(plugin, 'shutdown', {}, []), this.shutdownTimeoutMs, `timed out after ${formatDuration(this.shutdownTimeoutMs)}`)
      } catch (error) {
        this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" shutdown failed`, error instanceof PluginHookError ? error.remoteStack || error.message : error)
      }
    }
    if (plugin.status === 'running' || plugin.status === 'starting') {
      this.logPlugin(plugin, 'info', `Stopped plugin "${plugin.manifest.name}"`)
    }
    await this.cleanUp(plugin)
  }

  /** @param {PluginEntry} plugin */
  async cleanUp(plugin) {
    plugin.runId++
    clearTimeout(plugin.restartTimer)
    plugin.restartTimer = null
    this.stopJobs(plugin)
    for (const unsubscribe of plugin.subscriptions.splice(0)) unsubscribe()
    // Hooks that are still running can stop their work
    for (const controller of plugin.hookControllers) controller.abort(new Error('The plugin stopped'))
    plugin.hookControllers.clear()
    plugin.hooks = new Set()
    plugin.module = null
    const pluginProcess = plugin.process
    plugin.process = null
    if (pluginProcess) await pluginProcess.stop()
    clearRequireCache(await this.getFolderPaths(plugin))
    // Writes the plugin made before it stopped are saved before it can start again and read its storage
    if (plugin.manifest) await this.storageQueues.get(`plugin:${plugin.manifest.id}`)
  }

  /** Stop all running plugins, e.g. when the server stops. Does not change whether they are enabled. */
  async stopAll() {
    for (const plugin of this.plugins) {
      if (plugin.status === 'restarting') {
        await this.cleanUp(plugin)
        plugin.status = this.getStoppedStatus(plugin)
      }
      if (plugin.status !== 'running') continue
      await this.stop(plugin)
      plugin.status = this.getStoppedStatus(plugin)
    }
  }

  /** Stop all plugins, for server shutdown */
  shutdown() {
    this.stopDevWatcher()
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
    // The old entry stays in the list until the new one is ready, so the plugin can be found meanwhile
    const updated = await this.discover({ basePath: Path.dirname(plugin.path), dirname: plugin.dirname, isDev: plugin.isDev, replacing: plugin })
    const index = this.plugins.indexOf(plugin)
    if (index >= 0) this.plugins.splice(index, 1, updated)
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
        const pinnedKey = plugin.instance?.signingKey || null
        await this.checkSignature(plugin.signature, { pinnedKey })
        updates.approvedHash = plugin.hash
        updates.signingKey = plugin.signature?.status === 'valid' ? plugin.signature.publicKey : pinnedKey
        this.logPlugin(plugin, 'info', `Plugin "${plugin.manifest.name}" v${plugin.manifest.version} approved (files ${plugin.hash})`)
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
      if (deleteData) {
        await fs.remove(this.getDataPath(plugin)).catch((error) => this.logPlugin(plugin, 'error', `Failed to remove the data folder of plugin "${plugin.manifest.name}"`, error))
      }
      if (instance && deleteData) {
        await instance.destroy()
      } else if (instance) {
        instance.set({ isEnabled: false, approvedHash: null, source: null })
        await instance.save()
      }
      this.logPlugin(plugin, 'info', `Uninstalled plugin "${plugin.manifest.name}"${deleteData ? ' and deleted its data' : ''}`)
      this.notifyPluginsChanged()
    })
  }

  /** Tell clients that plugins changed, so they load the plugin extensions again */
  notifyPluginsChanged() {
    SocketAuthority.emitter('plugins_updated', null)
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
      permissions: manifest?.permissions || null,
      // Plugins with full access, and plugins for API version 0, run inside the server
      runsInOwnProcess: manifest ? this.runsInOwnProcess(plugin) : null,
      pid: plugin.process?.pid ?? null,
      status: plugin.status,
      isLoaded: this.isLoaded(plugin),
      isDev: plugin.isDev,
      error: plugin.error,
      hash: plugin.hash,
      // The author's signature of the files, and the key that signed the installed version
      signature: plugin.signature,
      signingKey: instance?.signingKey ? { publicKey: instance.signingKey, keyId: getKeyId(instance.signingKey) } : null,
      wasApproved: !!instance?.approvedHash,
      isEnabled: !!instance?.isEnabled,
      hasRecord: !!instance,
      // The link of the repository can have an access token in it
      source: instance?.source ? { ...instance.source, ...(instance.source.repositoryUrl ? { repositoryUrl: redactUrlQuery(instance.source.repositoryUrl) } : {}) } : null,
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
   * Running plugins with extensions or pages the user can use, or settings for users. Sent to clients on login/authorize.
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
        pages: plugin.manifest.pages.filter((page) => this.checkUserCanUsePage(user, page)).map((page) => ({ name: page.name, label: page.label, labelKey: page.labelKey || null, icon: page.icon || null, type: page.html ? 'html' : 'blocks' })),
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
      .filter((plugin) => plugin.extensions.length || plugin.hasUserConfig || plugin.pages.length)
  }

  /**
   * What plugins can add to clients on this server, so apps can tell which of it they can show.
   * Apps ignore extensions with targets they do not support, and show something else, like a link
   * to the web client, for page blocks and form fields of types they do not know.
   *
   * @returns {PluginClientCapabilities}
   */
  getCapabilities() {
    return {
      version: CLIENT_FORMAT_VERSION,
      extensionTargets: [...EXTENSION_TARGETS],
      panelTargets: [...PANEL_EXTENSION_TARGETS],
      // "frame" is not returned by onPage: the server sends it for HTML pages
      pageBlockTypes: [...PAGE_BLOCK_TYPES, 'frame'],
      formFieldTypes: [...FORM_FIELD_TYPES]
    }
  }
}

// The methods in ./pluginManager are part of PluginManager, split by topic
for (const part of [require('./pluginManager/process'), require('./pluginManager/install'), require('./pluginManager/hooks'), require('./pluginManager/settings'), require('./pluginManager/jobs'), require('./pluginManager/routes')]) {
  for (const name of Object.getOwnPropertyNames(part.prototype)) {
    if (name !== 'constructor') Object.defineProperty(PluginManager.prototype, name, Object.getOwnPropertyDescriptor(part.prototype, name))
  }
}

module.exports = new PluginManager()
