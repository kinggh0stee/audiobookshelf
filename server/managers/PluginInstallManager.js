const Path = require('path')
const crypto = require('crypto')

const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const PluginManager = require('./PluginManager')
const PluginRepositoryManager = require('./PluginRepositoryManager')
const { hashFile, hashPluginFolderWithContent } = require('../utils/pluginFiles')
const { verifyPluginSignature } = require('../utils/pluginSignature')
const { validatePermissions } = require('../utils/pluginManifest')
const { redactUrlQuery } = require('../utils/pluginUrls')

/** A staged plugin that is not installed is removed after this long */
const STAGED_MAX_AGE_MS = 30 * 60 * 1000
/** Staged plugins kept at once. Staging another removes the oldest. */
const MAX_STAGED = 5
const FILENAME_MAX_LENGTH = 255
const STAGED_NOT_FOUND = 'This plugin was not found. Upload it or enter its link again.'

/**
 * @typedef {import('../models/Plugin').PluginSource} PluginSource
 *
 * @typedef StagedPlugin A plugin zip that was unpacked and checked, waiting for the root user to install it
 * @property {string} id
 * @property {string} extractedPath temporary folder in the plugins folder
 * @property {string} pluginRoot folder with manifest.json, in extractedPath
 * @property {import('../utils/pluginManifest').PluginManifest} manifest
 * @property {{ type: 'url', url: string }|{ type: 'file', filename: string }} origin
 * @property {string} sha256 of the zip
 * @property {import('../utils/pluginSignature').PluginSignature} signature
 * @property {string[]} warnings what the root user should know before replacing the installed plugin with it
 * @property {string|null} signatureRefusal why the signing rules would refuse it, when it was staged
 * @property {number} createdAt
 * @property {NodeJS.Timeout} expireTimer
 */

/**
 * @param {*} input
 * @returns {{ url?: string, error?: string }} the http(s) url of a plugin zip
 */
function validateDownloadUrl(input) {
  if (typeof input !== 'string' || !input.trim()) return { error: 'Enter the link to the plugin zip file' }
  let url = null
  try {
    url = new URL(input.trim())
  } catch {
    return { error: 'The link is not a valid URL' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'The link must start with http:// or https://' }
  if (url.username || url.password) return { error: 'The link cannot contain a username or password' }
  url.hash = ''
  return { url: url.toString() }
}

/**
 * @param {*} filename name of an uploaded file
 * @returns {string} the name without folders, for showing to the user
 */
function cleanFilename(filename) {
  const name = typeof filename === 'string' ? Path.basename(filename.replace(/\\/g, '/')) : ''
  return (name || 'plugin.zip').slice(0, FILENAME_MAX_LENGTH)
}

/**
 * Installs plugins from a zip file that the root user uploads, or from a link to one.
 * The zip is unpacked and checked first ("staged") so the root user can see the plugin's
 * name, version and permissions, and then installed with installStaged.
 */
class PluginInstallManager {
  constructor() {
    /** @type {Map<string, StagedPlugin>} */
    this.staged = new Map()
    this.maxAgeMs = STAGED_MAX_AGE_MS
  }

  /** @throws {PluginManager.PluginError} when plugins cannot be installed now */
  checkCanInstall() {
    const { PluginError } = PluginManager
    if (!PluginManager.enabled || !PluginManager.pluginsPath) throw new PluginError(400, 'Plugins are not enabled')
    if (PluginManager.loadError) throw new PluginError(400, PluginManager.loadError)
  }

  /**
   * Download a plugin zip and stage it
   *
   * @param {*} urlInput
   * @returns {Promise<StagedPlugin>}
   * @throws {PluginManager.PluginError}
   */
  async stageFromUrl(urlInput) {
    const { PluginError } = PluginManager
    this.checkCanInstall()
    const { url, error } = validateDownloadUrl(urlInput)
    if (error) throw new PluginError(400, error)

    Logger.info(`[PluginInstallManager] Downloading a plugin from "${redactUrlQuery(url)}"`)
    const zipPath = PluginManager.getTempDownloadPath()
    try {
      let sha256 = null
      try {
        sha256 = await PluginRepositoryManager.downloadFile(url, zipPath)
      } catch (downloadError) {
        throw new PluginError(400, downloadError.message)
      }
      return await this.stageZip(zipPath, { type: 'url', url: redactUrlQuery(url) }, sha256, 'The download')
    } finally {
      await fs.remove(zipPath).catch(() => {})
    }
  }

  /**
   * Stage an uploaded plugin zip
   *
   * @param {{ tempFilePath: string, name: string, size: number, truncated?: boolean }|null|undefined} file from the upload parser
   * @returns {Promise<StagedPlugin>}
   * @throws {PluginManager.PluginError}
   */
  async stageFromUpload(file) {
    const { PluginError } = PluginManager
    try {
      this.checkCanInstall()
      if (!file?.tempFilePath) throw new PluginError(400, 'Upload a plugin zip file in the "file" field')
      if (file.truncated || file.size > PluginRepositoryManager.downloadMaxBytes) {
        throw new PluginError(400, `The file is bigger than ${Math.round(PluginRepositoryManager.downloadMaxBytes / 1024 / 1024)} MB`)
      }
      const sha256 = await hashFile(file.tempFilePath)
      return await this.stageZip(file.tempFilePath, { type: 'file', filename: cleanFilename(file.name) }, sha256, 'The file')
    } finally {
      if (file?.tempFilePath) await fs.remove(file.tempFilePath).catch(() => {})
    }
  }

  /**
   * Unpack a plugin zip into the plugins folder and check its manifest
   *
   * @param {string} zipPath
   * @param {StagedPlugin['origin']} origin
   * @param {string} sha256
   * @param {string} what what the zip is, for error messages
   * @returns {Promise<StagedPlugin>}
   * @throws {PluginManager.PluginError}
   */
  async stageZip(zipPath, origin, sha256, what) {
    const { PluginError } = PluginManager
    const extractedPath = await PluginManager.createTempFolder()
    try {
      await PluginRepositoryManager.extractZip(zipPath, extractedPath, what)
      const pluginRoot = await PluginRepositoryManager.findPluginRoot(extractedPath, what)
      const manifest = await PluginManager.readManifest(pluginRoot)
      if (!(await fs.pathExists(Path.join(pluginRoot, 'index.js')))) throw new Error('index.js not found')
      const incompatibility = PluginManager.getIncompatibility(manifest)
      if (incompatibility) throw new Error(incompatibility)
      const installed = PluginManager.getPlugin(manifest.id)
      if (installed?.isDev) throw new Error(`A plugin with id "${manifest.id}" is in the development plugins folder`)

      // Shown before installing. The signature is checked again when the plugin is installed.
      const hashes = await hashPluginFolderWithContent(pluginRoot)
      const signature = await verifyPluginSignature(pluginRoot, { id: manifest.id, version: manifest.version, ...hashes })
      const record = await Database.pluginModel.findByPk(manifest.id)
      const signatureRefusal = await PluginManager.getSignatureRefusal(signature, { pinnedKey: record?.signingKey || null })

      const warnings = await PluginManager.getReplaceWarnings(installed, record, { manifest, source: origin, signature })

      /** @type {StagedPlugin} */
      const staged = { id: crypto.randomUUID(), extractedPath, pluginRoot, manifest, origin, sha256, signature, signatureRefusal, warnings, createdAt: Date.now(), expireTimer: null }
      staged.expireTimer = setTimeout(() => this.discard(staged.id), this.maxAgeMs)
      staged.expireTimer.unref?.()
      this.staged.set(staged.id, staged)
      while (this.staged.size > MAX_STAGED) {
        await this.discard(this.staged.keys().next().value)
      }
      Logger.info(`[PluginInstallManager] Staged "${manifest.name}" v${manifest.version} from ${origin.type === 'url' ? `"${origin.url}"` : `the file "${origin.filename}"`}`)
      return staged
    } catch (error) {
      await fs.remove(extractedPath).catch(() => {})
      if (error instanceof PluginError) throw error
      Logger.error(`[PluginInstallManager] Cannot install the plugin from ${origin.type === 'url' ? `"${origin.url}"` : `the file "${origin.filename}"`}: ${error.message}`)
      throw new PluginError(400, error.message)
    }
  }

  /**
   * @param {StagedPlugin} staged
   * @returns {Object} what the root user is asked to install
   */
  toStagedJSON(staged) {
    const { manifest } = staged
    const installed = PluginManager.getPlugin(manifest.id)
    return {
      id: staged.id,
      pluginId: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description || null,
      owner: manifest.owner || null,
      apiVersion: manifest.apiVersion,
      permissions: manifest.permissions,
      configFormFields: manifest.config?.formFields || [],
      origin: staged.origin,
      isInsecure: staged.origin.type === 'url' && staged.origin.url.startsWith('http:'),
      sha256: staged.sha256,
      signature: staged.signature,
      // Why the plugin cannot be installed because of its signature, e.g. the installed version was signed and this one is not
      signatureRefusal: staged.signatureRefusal,
      // What to check before replacing the installed plugin, e.g. that this one comes from somewhere else
      warnings: staged.warnings || [],
      installed: installed?.manifest ? { name: installed.manifest.name, version: installed.manifest.version, source: PluginManager.toJSONForAdmin(installed).source } : null,
      expiresAt: staged.createdAt + this.maxAgeMs
    }
  }

  /**
   * Remove a staged plugin
   *
   * @param {string} id
   * @returns {Promise<boolean>} false if there was none with this id
   */
  async discard(id) {
    const staged = this.staged.get(id)
    if (!staged) return false
    this.staged.delete(id)
    clearTimeout(staged.expireTimer)
    await fs.remove(staged.extractedPath).catch((error) => Logger.error(`[PluginInstallManager] Failed to remove "${staged.extractedPath}"`, error))
    return true
  }

  /** Remove all staged plugins, e.g. when plugins are reloaded */
  async discardAll() {
    for (const id of [...this.staged.keys()]) await this.discard(id)
  }

  /**
   * Install or update a staged plugin, approve it and start it
   *
   * @param {string} id
   * @param {Object|null} permissions the permissions shown to the root user. A plugin that needs more waits for approval.
   * @returns {Promise<{ plugin: import('./PluginManager').PluginEntry, message: string|null, needsApproval: boolean }>}
   * @throws {PluginManager.PluginError}
   */
  async installStaged(id, permissions = null) {
    const { PluginError } = PluginManager
    this.checkCanInstall()
    const staged = typeof id === 'string' ? this.staged.get(id) : null
    if (!staged) throw new PluginError(404, STAGED_NOT_FOUND)
    this.staged.delete(id)
    clearTimeout(staged.expireTimer)
    if (!(await fs.pathExists(staged.pluginRoot))) {
      // The plugins folder was cleaned up since the plugin was staged
      await fs.remove(staged.extractedPath).catch(() => {})
      throw new PluginError(404, STAGED_NOT_FOUND)
    }

    /** @type {PluginSource} */
    const source = {
      type: staged.origin.type,
      ...(staged.origin.type === 'url' ? { url: staged.origin.url } : { filename: staged.origin.filename }),
      version: staged.manifest.version,
      sha256: staged.sha256,
      installedAt: Date.now()
    }
    const permissionErrors = []
    const approvedPermissions = permissions ? validatePermissions(permissions, 1, permissionErrors) : null
    try {
      return await PluginManager.installPluginFromFolder(staged.pluginRoot, { source, approvedPermissions: permissionErrors.length ? null : approvedPermissions })
    } finally {
      await fs.remove(staged.extractedPath).catch(() => {})
    }
  }
}

module.exports = new PluginInstallManager()
module.exports.validateDownloadUrl = validateDownloadUrl
module.exports.cleanFilename = cleanFilename
module.exports.STAGED_MAX_AGE_MS = STAGED_MAX_AGE_MS
module.exports.MAX_STAGED = MAX_STAGED
