const Path = require('path')
const semver = require('semver')

const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const TaskManager = require('./TaskManager')
const ShareManager = require('./ShareManager')
const RssFeedManager = require('./RssFeedManager')
const { version: serverVersion } = require('../../package.json')
const { isSameOrSubPath } = require('../utils/fileUtils')
const { validatePluginManifest, validateFormValues, getDefaultFormValues } = require('../utils/pluginManifest')

/** A plugin init that takes longer than this is marked as failed so the server can start */
const DEFAULT_INIT_TIMEOUT_MS = 30000

/**
 * @typedef {import('../utils/pluginManifest').PluginManifest} PluginManifest
 * @typedef {import('../utils/pluginManifest').PluginExtension} PluginExtension
 *
 * @typedef PluginModule
 * @property {(context: PluginContext) => Promise<void>|void} init Called once on server start
 * @property {(context: PluginActionContext, actionName: string, target: string, data: Object<string, *>) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onAction]
 * @property {(context: PluginContext, config: Object<string, *>) => Promise<PluginHookReturn|void>|PluginHookReturn|void} [onConfigSave]
 *
 * @typedef PluginHookReturn
 * @property {string} [message] Shown to the user on success
 * @property {string} [error] Fails the request and is shown to the user
 *
 * @typedef PluginContext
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
 * @typedef PluginActionContextProps
 * @property {import('../models/User')} user User that triggered the action
 * @property {import('../models/LibraryItem')} [libraryItem] For item targets, the (expanded) library item
 *
 * @typedef {PluginContext & PluginActionContextProps} PluginActionContext
 *
 * @typedef PluginEntry
 * @property {string} dirname Folder name in the plugins directory
 * @property {string} path Absolute path to the plugin folder
 * @property {PluginManifest|null} manifest
 * @property {PluginModule|null} module
 * @property {import('../models/Plugin')|null} instance
 * @property {string|null} error Why the plugin failed to load or init
 *
 * @typedef PluginHookResult
 * @property {boolean} success
 * @property {string|null} message Message from the plugin to show the user
 * @property {boolean} [threw] True if the plugin hook threw
 */

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * @param {string} path
 * @returns {Promise<string>} the real path, or the resolved path when it does not exist
 */
const realpathOrResolve = (path) => fs.realpath(path).catch(() => Path.resolve(path))

/**
 * Reject with `message` if `promise` has not settled after `ms`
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
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

class PluginManager {
  constructor() {
    /** Plugins are opt-in with env ALLOW_PLUGINS=1 */
    this.enabled = false
    /** @type {string|null} */
    this.pluginsPath = null
    /** @type {string|null} Why no plugins were loaded, shown to admins */
    this.loadError = null
    /** @type {PluginEntry[]} Every folder found in the plugins directory, including ones that failed to load */
    this.plugins = []
    /** @type {import('./PodcastManager')|null} */
    this.podcastManager = null
    this.initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS
  }

  /** @returns {string} the plugins folder, {MetadataPath}/plugins */
  getDefaultPluginsPath() {
    return Path.join(global.MetadataPath, 'plugins')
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
    return !plugin.error && !!plugin.module && !!plugin.instance
  }

  /**
   * Load, validate and init all plugins in the plugins directory
   *
   * @param {Object} options
   * @param {import('./PodcastManager')} [options.podcastManager]
   * @param {string} [options.pluginsPath] Defaults to {MetadataPath}/plugins
   * @param {boolean} [options.enabled] Defaults to env ALLOW_PLUGINS=1
   * @param {number} [options.initTimeoutMs] How long each plugin init can take
   */
  async init({ podcastManager = null, pluginsPath = null, enabled = process.env.ALLOW_PLUGINS === '1', initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS } = {}) {
    this.enabled = !!enabled
    this.plugins = []
    this.loadError = null
    this.initTimeoutMs = initTimeoutMs
    if (!this.enabled) {
      Logger.debug('[PluginManager] Plugins are not enabled (set ALLOW_PLUGINS=1 to enable)')
      return
    }

    this.podcastManager = podcastManager
    this.pluginsPath = pluginsPath || this.getDefaultPluginsPath()
    Logger.info(`[PluginManager] Plugins are enabled. Loading plugins from "${this.pluginsPath}"`)

    try {
      await fs.ensureDir(this.pluginsPath)
    } catch (error) {
      this.loadError = `Failed to create the plugins folder: ${error.message}`
      Logger.error(`[PluginManager] Failed to create plugins directory "${this.pluginsPath}"`, error)
      return
    }

    // Users with upload permission can write files inside library folders
    let libraryFolderPath = null
    try {
      libraryFolderPath = await this.getLibraryFolderOverlappingPluginsPath()
    } catch (error) {
      this.loadError = `Failed to check the plugins folder against library folders: ${error.message}`
      Logger.error(`[PluginManager] ${this.loadError}`)
      return
    }
    if (libraryFolderPath) {
      this.loadError = `No plugins were loaded: the plugins folder "${this.pluginsPath}" overlaps the library folder "${libraryFolderPath}". Users who can upload can write files in library folders, so the two must not overlap.`
      Logger.error(`[PluginManager] ${this.loadError}`)
      return
    }

    const dirnames = await this.getPluginDirnames()
    for (const dirname of dirnames) {
      this.plugins.push(await this.loadPlugin(dirname))
    }

    for (const plugin of this.plugins) {
      if (plugin.error) continue
      await this.initPlugin(plugin)
    }

    Logger.info(`[PluginManager] ${this.loadedPlugins.length} of ${this.plugins.length} plugin(s) loaded`)
  }

  /**
   * Plugins must not load from a folder that is inside a library folder, or that contains one,
   * because users who can upload can write files there.
   *
   * @returns {Promise<string|null>} path of the first library folder that overlaps the plugins folder
   */
  async getLibraryFolderOverlappingPluginsPath() {
    const pluginsRealPath = await realpathOrResolve(this.pluginsPath)
    const libraryFolders = await Database.libraryFolderModel.findAll({ attributes: ['path'] })
    for (const libraryFolder of libraryFolders) {
      if (!libraryFolder.path) continue
      const folderRealPath = await realpathOrResolve(libraryFolder.path)
      if (isSameOrSubPath(folderRealPath, pluginsRealPath) || isSameOrSubPath(pluginsRealPath, folderRealPath)) {
        return libraryFolder.path
      }
    }
    return null
  }

  /**
   * Folders (or symlinks to folders) in the plugins directory, sorted by name
   *
   * @returns {Promise<string[]>}
   */
  async getPluginDirnames() {
    let entries = []
    try {
      entries = await fs.readdir(this.pluginsPath)
    } catch (error) {
      Logger.error(`[PluginManager] Failed to read plugins directory "${this.pluginsPath}"`, error)
      return []
    }

    const dirnames = []
    for (const name of entries.sort()) {
      if (name.startsWith('.')) continue
      const stat = await fs.stat(Path.join(this.pluginsPath, name)).catch(() => null)
      if (stat?.isDirectory()) dirnames.push(name)
    }
    return dirnames
  }

  /**
   * Read & validate the manifest then require index.js
   *
   * @param {string} dirname
   * @returns {Promise<PluginEntry>}
   */
  async loadPlugin(dirname) {
    const pluginPath = Path.join(this.pluginsPath, dirname)
    /** @type {PluginEntry} */
    const plugin = {
      dirname,
      path: pluginPath,
      manifest: null,
      module: null,
      instance: null,
      error: null
    }

    try {
      const manifestPath = Path.join(pluginPath, 'manifest.json')
      const indexPath = Path.join(pluginPath, 'index.js')
      if (!(await fs.pathExists(manifestPath))) throw new Error('manifest.json not found')
      if (!(await fs.pathExists(indexPath))) throw new Error('index.js not found')

      let manifestJson = null
      try {
        manifestJson = JSON.parse(await fs.readFile(manifestPath, 'utf8'))
      } catch (error) {
        throw new Error(`manifest.json is not valid JSON: ${error.message}`)
      }

      const { manifest, errors } = validatePluginManifest(manifestJson)
      if (!manifest) throw new Error(`Invalid manifest.json: ${errors.join('; ')}`)
      plugin.manifest = manifest

      if (manifest.requiredServerVersion && !semver.satisfies(serverVersion, manifest.requiredServerVersion, { includePrerelease: true })) {
        throw new Error(`Requires server version "${manifest.requiredServerVersion}" but server is v${serverVersion}`)
      }

      const duplicate = this.plugins.find((p) => p.manifest?.id === manifest.id && !p.error)
      if (duplicate) {
        throw new Error(`A plugin with id "${manifest.id}" is already loaded from "${duplicate.dirname}"`)
      }

      /** @type {PluginModule} */
      const pluginModule = require(indexPath)
      if (typeof pluginModule?.init !== 'function') {
        throw new Error('index.js must export an "init" function')
      }
      for (const hook of ['onAction', 'onConfigSave']) {
        if (pluginModule[hook] !== undefined && typeof pluginModule[hook] !== 'function') {
          throw new Error(`"${hook}" exported by index.js must be a function`)
        }
      }
      if (manifest.extensions.length && typeof pluginModule.onAction !== 'function') {
        throw new Error('index.js must export an "onAction" function when the manifest has extensions')
      }

      plugin.module = pluginModule
    } catch (error) {
      plugin.error = error.message
      Logger.error(`[PluginManager] Failed to load plugin in "${dirname}": ${error.message}`)
    }
    return plugin
  }

  /**
   * Create or update the plugin db record then call the plugin init hook
   *
   * @param {PluginEntry} plugin
   */
  async initPlugin(plugin) {
    const { manifest } = plugin
    try {
      const defaultConfig = getDefaultFormValues(manifest.config?.formFields)
      let instance = await Database.pluginModel.findByPk(manifest.id)
      if (!instance) {
        instance = await Database.pluginModel.create({
          id: manifest.id,
          name: manifest.name,
          version: manifest.version,
          config: Object.keys(defaultConfig).length ? defaultConfig : null
        })
      } else {
        instance.name = manifest.name
        instance.version = manifest.version
        // Fill in defaults for config fields added since the config was last saved
        const currentConfig = isPlainObject(instance.config) ? instance.config : {}
        const missingDefaults = Object.keys(defaultConfig).filter((key) => !(key in currentConfig))
        if (missingDefaults.length) {
          instance.config = { ...defaultConfig, ...currentConfig }
        }
        if (instance.changed()) await instance.save()
      }
      plugin.instance = instance
    } catch (error) {
      plugin.error = `Failed to save plugin record: ${error.message}`
      Logger.error(`[PluginManager] Failed to save plugin record for "${manifest.name}"`, error)
      return
    }

    try {
      const initPromise = Promise.resolve().then(() => plugin.module.init(this.getContext(plugin)))
      await withTimeout(initPromise, this.initTimeoutMs, `timed out after ${this.initTimeoutMs / 1000} seconds`)
      Logger.info(`[PluginManager] Initialized plugin "${manifest.name}" v${manifest.version}`)
    } catch (error) {
      plugin.error = `init failed: ${error?.message || error}`
      Logger.error(`[PluginManager] Plugin "${manifest.name}" init failed`, error)
    }
  }

  /**
   * Context passed to every plugin hook
   *
   * @param {PluginEntry} plugin
   * @param {Object} [extra] Hook specific properties
   * @returns {PluginContext}
   */
  getContext(plugin, extra = {}) {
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
   * @returns {PluginEntry|null} plugin if it loaded successfully
   */
  getLoadedPlugin(id) {
    if (typeof id !== 'string') return null
    const pluginId = id.toLowerCase()
    return this.loadedPlugins.find((plugin) => plugin.manifest.id === pluginId) || null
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
      const result = await plugin.module[hookName](...args)
      if (isPlainObject(result) && result.error) {
        return { success: false, message: String(result.error) }
      }
      return {
        success: true,
        message: isPlainObject(result) && typeof result.message === 'string' ? result.message : null
      }
    } catch (error) {
      Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" ${hookName} threw an error`, error)
      return { success: false, message: null, threw: true }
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
    return this.callHook(plugin, 'onAction', [this.getContext(plugin, actionContext), extension.name, extension.target, values])
  }

  /**
   * Validate and save plugin config. The plugin onConfigSave hook can reject the config by returning { error }.
   * Keys in the stored config that are not config form fields are kept.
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

    const { values, errors } = validateFormValues(formFields, configInput)
    if (errors.length) {
      return { success: false, message: null, errors }
    }

    let hookResult = { success: true, message: null }
    if (typeof plugin.module.onConfigSave === 'function') {
      hookResult = await this.callHook(plugin, 'onConfigSave', [this.getContext(plugin), values])
      if (!hookResult.success) return hookResult
    }

    const currentConfig = isPlainObject(plugin.instance.config) ? plugin.instance.config : {}
    plugin.instance.config = { ...currentConfig, ...values }
    await plugin.instance.save()
    Logger.info(`[PluginManager] Saved config for plugin "${plugin.manifest.name}"`)
    return hookResult
  }

  /**
   * Plugin data for the plugins config page (admin only, includes config)
   *
   * @param {PluginEntry} plugin
   */
  toJSONForAdmin(plugin) {
    const { manifest } = plugin
    return {
      id: manifest?.id || null,
      dirname: plugin.dirname,
      name: manifest?.name || plugin.dirname,
      version: manifest?.version || null,
      description: manifest?.description || null,
      owner: manifest?.owner || null,
      repositoryUrl: manifest?.repositoryUrl || null,
      documentationUrl: manifest?.documentationUrl || null,
      isLoaded: this.isLoaded(plugin),
      error: plugin.error,
      manifest,
      config: plugin.instance?.config ?? null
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
