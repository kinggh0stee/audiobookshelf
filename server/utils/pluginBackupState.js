const Database = require('../Database')
const Logger = require('../Logger')

/** Key of the settings row with the plugin repositories, see PluginRepositoryManager */
const REPOSITORIES_SETTINGS_KEY = 'plugin-repositories'
/** Key of the settings row with the plugin signing settings, see PluginSigningManager */
const SIGNING_SETTINGS_KEY = 'plugin-signing'
/** Settings rows that only the root user changes */
const SETTINGS_KEYS = [REPOSITORIES_SETTINGS_KEY, SIGNING_SETTINGS_KEY]

/**
 * @typedef PluginBackupState Plugin state that only the root user changes
 * @property {Map<string, { approvedHash: string|null, isEnabled: boolean, source: Object|null, signingKey: string|null }>} plugins by plugin id
 * @property {Map<string, Object|null>} settings value of each settings row in SETTINGS_KEYS, null when there is none
 */

/**
 * Read the plugin state that a backup restore must not change.
 * Admins can restore backups, and a backup is a database file anyone can edit:
 * restoring one must not approve, enable or change the source or signing key of plugins, or change plugin repositories or signing settings.
 *
 * @returns {Promise<PluginBackupState>}
 */
async function readPluginBackupState() {
  const rows = await Database.pluginModel.findAll()
  const settings = new Map()
  for (const key of SETTINGS_KEYS) {
    const setting = await Database.models.setting.findByPk(key)
    settings.set(key, setting ? setting.value : null)
  }
  return {
    plugins: new Map(rows.map((row) => [row.id, { approvedHash: row.approvedHash || null, isEnabled: !!row.isEnabled, source: row.source || null, signingKey: row.signingKey || null }])),
    settings
  }
}

/**
 * After a backup was restored, put back the plugin state from before the restore.
 * Plugins that were not in the database before are neither approved nor enabled, so the root user approves them again.
 * If that fails, all plugin approvals are removed.
 *
 * @param {PluginBackupState} state from readPluginBackupState before the restore
 */
async function restorePluginBackupState(state) {
  try {
    const missingIds = new Set(state.plugins.keys())
    const rows = await Database.pluginModel.findAll()
    for (const row of rows) {
      missingIds.delete(row.id)
      const previous = state.plugins.get(row.id) || { approvedHash: null, isEnabled: false, source: null, signingKey: null }
      if ((row.approvedHash || null) !== previous.approvedHash && row.approvedHash) {
        Logger.warn(`[PluginBackupState] The restored backup approves plugin "${row.name}" differently. Keeping the approval from before the restore.`)
      }
      row.set({ approvedHash: previous.approvedHash, isEnabled: previous.isEnabled, source: previous.source, signingKey: previous.signingKey })
      if (row.changed()) await row.save()
    }
    // Plugins that were installed after the backup was made. Their settings and stored data are gone, but they stay approved.
    for (const id of missingIds) {
      await Database.pluginModel.create({ id, ...state.plugins.get(id) })
    }

    for (const [key, value] of state.settings) {
      if (value) {
        await Database.models.setting.upsert({ key, value })
      } else {
        await Database.models.setting.destroy({ where: { key } })
      }
    }
  } catch (error) {
    Logger.error('[PluginBackupState] Failed to keep the plugin state across the restore. Removing all plugin approvals.', error)
    await Database.pluginModel.update({ approvedHash: null }, { where: {} }).catch((updateError) => Logger.error('[PluginBackupState] Failed to remove plugin approvals', updateError))
  }
}

module.exports = { readPluginBackupState, restorePluginBackupState, REPOSITORIES_SETTINGS_KEY, SIGNING_SETTINGS_KEY }
