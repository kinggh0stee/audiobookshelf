const { DataTypes, Model } = require('sequelize')

/**
 * @typedef PluginSource Where an installed plugin came from, null when it was copied into the plugins folder by hand
 * @property {'repository'|'url'|'file'} type repository: from a plugin repository. url: from a link to a zip file. file: from an uploaded zip file.
 * @property {string} [repositoryId] repository only
 * @property {string} [repositoryUrl] repository only
 * @property {string} [repositoryName] repository only
 * @property {string} [downloadUrl] repository only
 * @property {string} [url] url only: the link the zip was downloaded from
 * @property {string} [filename] file only: the name of the uploaded file
 * @property {string} version
 * @property {string} sha256 of the zip
 * @property {number} installedAt
 */

/**
 * @typedef PluginJobState The last run of a scheduled job
 * @property {number} startedAt
 * @property {number|null} finishedAt
 * @property {number|null} durationMs
 * @property {'schedule'|'manual'} trigger
 * @property {boolean|null} success null while it runs
 * @property {string|null} message from the plugin, or why the run failed
 */

/**
 * One record per plugin, keyed by the `id` in its manifest.json.
 * Stores the plugin's config (edited by admins on the plugin config page),
 * `extraData` (the plugin's own storage), whether it is enabled, the hash
 * of the plugin files the root user approved, and the last run of each scheduled job.
 * Settings and storage for each user are in the pluginUserData table.
 *
 * The record is kept when the plugin folder is removed so that re-installing
 * the plugin keeps its config.
 */
class Plugin extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {UUIDV4} */
    this.id
    /** @type {string} */
    this.name
    /** @type {string} */
    this.version
    /** @type {Object<string, *>|null} */
    this.config
    /** @type {Object<string, *>|null} */
    this.extraData
    /** @type {boolean} */
    this.isEnabled
    /** @type {string|null} hash of the plugin files that were approved, see utils/pluginFiles.hashPluginFolder */
    this.approvedHash
    /** @type {PluginSource|null} */
    this.source
    /** @type {Object<string, PluginJobState>|null} keyed by job name */
    this.jobState
    /** @type {string|null} public key that signed the installed version, see utils/pluginSignature. Updates must be signed with it. */
    this.signingKey
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
  }

  /**
   * Add columns this model has that the plugins table is missing.
   * Databases created by a development version of the plugin system have a plugins table without them.
   *
   * @returns {Promise<string[]>} names of the columns added
   */
  static async addMissingColumns() {
    const queryInterface = this.sequelize.getQueryInterface()
    const tableColumns = await queryInterface.describeTable(this.getTableName())
    const added = []
    for (const [name, attribute] of Object.entries(this.getAttributes())) {
      if (tableColumns[name]) continue
      await queryInterface.addColumn(this.getTableName(), name, {
        type: attribute.type,
        allowNull: attribute.allowNull !== false,
        defaultValue: attribute.defaultValue
      })
      added.push(name)
    }
    return added
  }

  /**
   * Initialize model
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        id: {
          type: DataTypes.UUID,
          primaryKey: true
        },
        name: DataTypes.STRING,
        version: DataTypes.STRING,
        config: DataTypes.JSON,
        extraData: DataTypes.JSON,
        isEnabled: {
          type: DataTypes.BOOLEAN,
          allowNull: false,
          defaultValue: false
        },
        approvedHash: DataTypes.STRING,
        source: DataTypes.JSON,
        jobState: DataTypes.JSON,
        signingKey: DataTypes.STRING
      },
      {
        sequelize,
        modelName: 'plugin'
      }
    )
  }
}

module.exports = Plugin
