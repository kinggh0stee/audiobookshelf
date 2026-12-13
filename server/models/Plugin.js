const { DataTypes, Model } = require('sequelize')

/**
 * One record per installed plugin, keyed by the `id` in its manifest.json.
 * Stores the plugin's config (edited by admins on the plugin config page)
 * and `extraData`, free storage the plugin itself can use.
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
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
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
        extraData: DataTypes.JSON
      },
      {
        sequelize,
        modelName: 'plugin'
      }
    )
  }
}

module.exports = Plugin
