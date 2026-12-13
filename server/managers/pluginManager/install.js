const Path = require('path')
const fs = require('../../libs/fsExtra')
const Logger = require('../../Logger')
const Database = require('../../Database')
const { PluginError } = require('../../utils/pluginError')
const { INSTALL_TEMP_PREFIX, BACKUP_TEMP_PREFIX, DOWNLOAD_TEMP_PREFIX } = require('./shared')

/**
 * @typedef {import('../PluginManager').PluginEntry} PluginEntry
 */

/** Installing plugins, checking signatures and reloading development plugins. The methods are added to PluginManager. */
class PluginManagerInstall {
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
   * @param {import('../../models/Plugin').PluginSource|null} options.source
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
}

module.exports = PluginManagerInstall
