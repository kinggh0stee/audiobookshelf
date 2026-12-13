const { DataTypes, Model } = require('sequelize')

/**
 * A plugin's data for one user: the user's settings for the plugin
 * (the form in the manifest's "userConfig") and the plugin's storage for that user.
 *
 * Deleted with the user, and with the plugin record when a plugin is uninstalled with its data.
 */
class PluginUserData extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {UUIDV4} */
    this.id
    /** @type {UUIDV4} */
    this.pluginId
    /** @type {UUIDV4} */
    this.userId
    /** @type {Object<string, *>|null} the user's settings */
    this.config
    /** @type {Object<string, *>|null} the plugin's storage for this user */
    this.storage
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
          defaultValue: DataTypes.UUIDV4,
          primaryKey: true
        },
        config: DataTypes.JSON,
        storage: DataTypes.JSON
      },
      {
        sequelize,
        modelName: 'pluginUserData',
        tableName: 'pluginUserData',
        indexes: [
          {
            name: 'plugin_user_data_plugin_id_user_id',
            unique: true,
            fields: ['pluginId', 'userId']
          }
        ]
      }
    )

    const { user, plugin } = sequelize.models
    plugin.hasMany(PluginUserData, {
      onDelete: 'CASCADE'
    })
    PluginUserData.belongsTo(plugin)

    user.hasMany(PluginUserData, {
      onDelete: 'CASCADE'
    })
    PluginUserData.belongsTo(user)
  }
}

module.exports = PluginUserData
