const Path = require('path')
const semver = require('semver')
const fs = require('../../libs/fsExtra')
const Logger = require('../../Logger')
const Database = require('../../Database')
const { getUnapprovedPermissions, mergePermissions, describePermissions } = require('../../utils/pluginManifest')
const { hashPluginFolderWithContent } = require('../../utils/pluginFiles')
const { verifyPluginSignature, getSignatureRefusal, getKeyId } = require('../../utils/pluginSignature')
const PluginSigningManager = require('../PluginSigningManager')
const { PluginError } = require('../../utils/pluginError')
const { PluginDevWatcher } = require('../../utils/pluginDevWatcher')
const { describeSource, INSTALL_TEMP_PREFIX, BACKUP_TEMP_PREFIX, DOWNLOAD_TEMP_PREFIX } = require('./shared')

/**
 * @typedef {import('../PluginManager').PluginEntry} PluginEntry
 */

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

/**
 * @param {import('../../models/Plugin').PluginSource} previous
 * @param {{ type: string, url?: string, repositoryId?: string, repositoryUrl?: string }} next
 * @returns {boolean} both come from the same repository, or from links to the same place. Nobody can tell for files.
 */
function isSamePlace(previous, next) {
  if (previous.type !== next.type) return false
  if (next.type === 'repository') return previous.repositoryId === next.repositoryId || previous.repositoryUrl === next.repositoryUrl
  if (next.type !== 'url') return true
  // On sites like GitHub, the first two folders of the path are the project
  const getPlace = (url) => {
    const { origin, pathname } = new URL(url)
    return [origin, ...pathname.split('/').slice(1, -1).slice(0, 2)].join('/').toLowerCase()
  }
  try {
    return getPlace(previous.url) === getPlace(next.url)
  } catch {
    return false
  }
}

/** Installing plugins, checking signatures and reloading development plugins. The methods are added to PluginManager. */
class PluginManagerInstall {
  /**
   * Watch the development plugins folder and reload plugins whose files change
   *
   * @param {number} delayMs
   */
  async startDevWatcher(delayMs) {
    const watcher = new PluginDevWatcher(this.devPluginsPath, (dirnames) => this.reloadDevPlugins(dirnames).catch((error) => Logger.error('[PluginManager] Failed to reload development plugins', error)), {
      debounceMs: delayMs,
      onError: (message) => Logger.warn(`[PluginManager] ${message}`)
    })
    this.devWatcher = watcher
    try {
      await watcher.start()
      Logger.info(`[PluginManager] Watching "${this.devPluginsPath}": development plugins reload when their files change`)
    } catch (error) {
      Logger.warn(`[PluginManager] Failed to watch the development plugins folder "${this.devPluginsPath}": ${error.message}`)
      this.stopDevWatcher()
    }
  }

  stopDevWatcher() {
    this.devWatcher?.close()
    this.devWatcher = null
  }

  /**
   * Reload development plugins whose files changed, start plugins in new folders and remove plugins whose folders were removed
   *
   * @param {string[]} dirnames names of folders in the development plugins folder
   */
  reloadDevPlugins(dirnames) {
    return this.runExclusive(async () => {
      if (!this.enabled || !this.devPluginsPath) return
      let changed = false
      for (const dirname of dirnames) {
        const existing = this.plugins.find((p) => p.isDev && p.dirname === dirname) || null
        const stat = await fs.stat(Path.join(this.devPluginsPath, dirname)).catch(() => null)
        if (existing) await this.stop(existing)

        if (!stat?.isDirectory()) {
          if (!existing) continue
          this.plugins = this.plugins.filter((p) => p !== existing)
          this.logPlugin(existing, 'info', `Removed development plugin "${existing.manifest?.name || dirname}": its folder is gone`)
          changed = true
          continue
        }

        let plugin = null
        if (existing) {
          plugin = await this.rediscover(existing)
        } else {
          plugin = await this.discover({ basePath: this.devPluginsPath, dirname, isDev: true })
          this.plugins.push(plugin)
        }
        if (this.canStart(plugin)) await this.start(plugin)
        const name = plugin.manifest?.name || dirname
        if (plugin.status === 'running') this.logPlugin(plugin, 'info', `${existing ? 'Reloaded' : 'Started new'} development plugin "${name}" after its files changed`)
        else if (plugin.status === 'failed') this.logPlugin(plugin, 'warn', `Development plugin "${name}" failed after its files changed: ${plugin.error}`)
        changed = true
      }
      if (changed) this.notifyPluginsChanged()
    })
  }

  /**
   * Refuse plugin files whose signature the signing rules do not accept, see utils/pluginSignature.getSignatureRefusal
   *
   * @param {import('../../utils/pluginSignature').PluginSignature|null} signature
   * @param {Object} [options]
   * @param {string|null} [options.pinnedKey] key that signed the installed version
   * @param {string|null} [options.expectedKey] key the repository index lists
   * @throws {PluginError}
   */
  async checkSignature(signature, { pinnedKey = null, expectedKey = null } = {}) {
    const refusal = await this.getSignatureRefusal(signature, { pinnedKey, expectedKey })
    if (refusal) throw new PluginError(400, refusal)
  }

  /**
   * @param {import('../../utils/pluginSignature').PluginSignature|null} signature
   * @param {Object} [options] see checkSignature
   * @param {string|null} [options.pinnedKey]
   * @param {string|null} [options.expectedKey]
   * @returns {Promise<string|null>} why the signing rules refuse the files, or null
   */
  async getSignatureRefusal(signature, { pinnedKey = null, expectedKey = null } = {}) {
    const { requireSignatures, trustedKeys } = await PluginSigningManager.getSettings()
    return getSignatureRefusal(signature || { status: 'unsigned', publicKey: null, keyId: null, error: null }, { pinnedKey, expectedKey, requireSignatures, trustedKeys: trustedKeys.map((key) => key.publicKey) })
  }

  /**
   * What the root user should know before a plugin replaces the installed one with the same id. The id is only
   * what the author wrote in the manifest, and the new files get the installed plugin's settings and data.
   *
   * @param {PluginEntry|null} existing
   * @param {import('../../models/Plugin')|null} record
   * @param {Object} replacement
   * @param {import('../../utils/pluginManifest').PluginManifest} replacement.manifest
   * @param {{ type: string, url?: string, repositoryId?: string, repositoryUrl?: string }|null} replacement.source
   * @param {import('../../utils/pluginSignature').PluginSignature} replacement.signature
   * @returns {Promise<string[]>}
   */
  async getReplaceWarnings(existing, record, { manifest, source, signature }) {
    const warnings = []
    const pinnedKey = record?.signingKey || null
    const hasSameKey = signature.status === 'valid' && signature.publicKey === pinnedKey
    if (existing?.manifest) {
      const { name, version } = existing.manifest
      const previousSource = existing.instance?.source || null
      if (!hasSameKey && previousSource && source && !isSamePlace(previousSource, source)) {
        warnings.push(`The installed "${name}" came${describeSource(previousSource)}, and this version comes from somewhere else. It gets the settings of the installed plugin, including saved passwords, and its stored data. Check that it is made by someone you trust.`)
      }
      if (semver.lt(manifest.version, version)) {
        warnings.push(`Version ${manifest.version} is older than the installed version ${version}. An older version can have bugs that were fixed since.`)
      }
    }
    if (pinnedKey && signature.status === 'valid' && !hasSameKey) {
      const { trustedKeys } = await PluginSigningManager.getSettings()
      const trustedKey = trustedKeys.find((key) => key.publicKey === signature.publicKey)
      warnings.push(`The installed plugin was signed with key ${getKeyId(pinnedKey)}, and this version with key ${signature.keyId}${trustedKey ? `, your trusted key "${trustedKey.name}"` : ''}. Any trusted key can replace the key of any plugin, so check that this author now makes the plugin.`)
    }
    return warnings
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
   * A plugin that needs permissions the root user has not approved is installed but not approved:
   * it waits for approval on the Plugins page.
   *
   * @param {string} folderPath folder with manifest.json and index.js, in the plugins folder (see createTempFolder). It is moved.
   * @param {Object} options
   * @param {import('../../models/Plugin').PluginSource|null} options.source
   * @param {(existing: PluginEntry|null) => void} [options.checkExisting] throws to refuse replacing the installed plugin
   * @param {import('../../utils/pluginManifest').PluginPermissions|null} [options.approvedPermissions] permissions the root user saw and approved when installing.
   * The permissions of the installed version, if it was approved, are approved too.
   * @param {string|null} [options.expectedKey] signing key the repository index lists for the plugin
   * @returns {Promise<{ plugin: PluginEntry, message: string|null, needsApproval: boolean }>}
   * @throws {PluginError}
   */
  installPluginFromFolder(folderPath, { source = null, checkExisting = null, approvedPermissions = null, expectedKey = null } = {}) {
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

      // The signature: a plugin signed when it was installed stays signed with the same key, or a trusted one
      const previousRecord = await Database.pluginModel.findByPk(manifest.id)
      let checkedHashes = null
      let signature = null
      try {
        checkedHashes = await hashPluginFolderWithContent(folderPath)
        signature = await verifyPluginSignature(folderPath, { id: manifest.id, version: manifest.version, ...checkedHashes })
      } catch (error) {
        throw new PluginError(400, error.message)
      }
      await this.checkSignature(signature, { pinnedKey: previousRecord?.signingKey || null, expectedKey })
      const signingKey = signature.status === 'valid' ? signature.publicKey : null
      const warnings = await this.getReplaceWarnings(existing, previousRecord, { manifest, source, signature })

      let targetPath = Path.join(this.pluginsPath, manifest.id)
      if (existing) {
        targetPath = existing.path
        if ((await fs.lstat(targetPath)).isSymbolicLink()) {
          throw new PluginError(400, `The folder of the installed plugin, "${existing.dirname}", is a symlink. Update the plugin where the symlink points to.`)
        }
      } else if (await fs.pathExists(targetPath)) {
        throw new PluginError(409, `The plugins folder already has a folder named "${manifest.id}"`)
      }

      let acceptedPermissions = approvedPermissions
      if (existing?.manifest && existing.hash && existing.instance?.approvedHash === existing.hash) {
        acceptedPermissions = mergePermissions(acceptedPermissions, existing.manifest.permissions)
      }

      const previousValues = previousRecord ? { isEnabled: previousRecord.isEnabled, approvedHash: previousRecord.approvedHash, source: previousRecord.source, name: previousRecord.name, version: previousRecord.version, signingKey: previousRecord.signingKey } : null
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
          this.logPlugin(manifest, 'error', `Failed to move the installed version of plugin "${manifest.name}" out of the way`, error)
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
          this.logPlugin(manifest, 'error', `Failed to put the installed version of plugin "${manifest.name}" back.${backupPath ? ` Its files are in "${backupPath}": move them to "${targetPath}" and reload the plugins.` : ''}`, error)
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
          this.logPlugin(manifest, 'error', `Failed to put the database record of plugin "${manifest.name}" back`, error)
        }
        if (existing) await bringBackExisting()
      }

      try {
        await fs.move(folderPath, targetPath)
      } catch (error) {
        this.logPlugin(manifest, 'error', `Failed to move plugin "${manifest.name}" into the plugins folder`, error)
        await restorePrevious()
        throw new PluginError(500, `Failed to move the plugin into the plugins folder: ${error.message}`)
      }

      const plugin = await this.discover({ basePath: Path.dirname(targetPath), dirname: Path.basename(targetPath), isDev: false })
      if (plugin.status !== 'failed' && plugin.hash !== checkedHashes.hash) {
        // The files are not the ones whose signature was checked
        await restorePrevious()
        throw new PluginError(409, 'The plugin files changed while the plugin was installed. Try again.')
      }
      const unapprovedPermissions = plugin.status !== 'failed' ? getUnapprovedPermissions(plugin.manifest.permissions, acceptedPermissions) : null
      if (unapprovedPermissions) {
        // Installed, but not approved: the root user approves its permissions on the Plugins page
        await this.saveRecord(plugin, { isEnabled, source, signingKey })
        plugin.status = this.getStoppedStatus(plugin)
        this.logPlugin(manifest, 'info', `Plugin "${manifest.name}" v${manifest.version} needs permissions that were not approved: ${describePermissions(unapprovedPermissions)}`)
      } else if (plugin.status !== 'failed') {
        await this.saveRecord(plugin, { isEnabled, approvedHash: plugin.hash, source, signingKey })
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
      this.logPlugin(manifest, 'info', `${existing ? 'Updated' : 'Installed'} plugin "${manifest.name}" v${manifest.version}${describeSource(source)}`)
      for (const warning of warnings) this.logPlugin(manifest, 'warn', warning)
      this.notifyPluginsChanged()

      let message = null
      if (unapprovedPermissions) {
        message = `"${manifest.name}" v${manifest.version} was installed, but it needs permissions that were not approved: ${describePermissions(unapprovedPermissions)}. Check them and approve the plugin to start it.`
      } else if (!isEnabled) {
        message = `"${manifest.name}" was updated to v${manifest.version}. It is still disabled: enable it to start it.`
      } else if (plugin.status !== 'running') {
        message = `The plugin was installed but failed to start: ${plugin.error}`
      }
      return { plugin, message, needsApproval: !!unapprovedPermissions }
    })
  }
}

module.exports = PluginManagerInstall
