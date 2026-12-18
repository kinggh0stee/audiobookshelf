/**
 * @typedef MigrationContext
 * @property {import('sequelize').QueryInterface} queryInterface - a Sequelize QueryInterface object.
 * @property {import('../Logger')} logger - a Logger object.
 *
 * @typedef MigrationOptions
 * @property {MigrationContext} context - an object containing the migration context.
 */

const migrationVersion = '2.40.0'
const migrationName = `${migrationVersion}-create-plugins-table`
const loggerPrefix = `[${migrationVersion} migration]`

/**
 * @param {typeof import('sequelize').DataTypes} DataTypes
 */
function getPluginColumns(DataTypes) {
  return {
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
    signingKey: DataTypes.STRING,
    createdAt: {
      type: DataTypes.DATE,
      allowNull: false
    },
    updatedAt: {
      type: DataTypes.DATE,
      allowNull: false
    }
  }
}

/**
 * @param {typeof import('sequelize').DataTypes} DataTypes
 */
function getPluginUserDataColumns(DataTypes) {
  return {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true
    },
    config: DataTypes.JSON,
    storage: DataTypes.JSON,
    createdAt: {
      type: DataTypes.DATE,
      allowNull: false
    },
    updatedAt: {
      type: DataTypes.DATE,
      allowNull: false
    },
    pluginId: {
      type: DataTypes.UUID,
      references: {
        model: {
          tableName: 'plugins'
        },
        key: 'id'
      },
      onDelete: 'CASCADE'
    },
    userId: {
      type: DataTypes.UUID,
      references: {
        model: {
          tableName: 'users'
        },
        key: 'id'
      },
      onDelete: 'CASCADE'
    }
  }
}

/**
 * This upward migration creates the plugins table and the pluginUserData table (settings and storage of plugins for each user).
 * If the plugins table exists (created by a development version of the plugin system), missing columns are added.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function up({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} UPGRADE BEGIN: ${migrationName}`)

  const DataTypes = queryInterface.sequelize.Sequelize.DataTypes
  const columns = getPluginColumns(DataTypes)
  if (await queryInterface.tableExists('plugins')) {
    logger.info(`${loggerPrefix} table "plugins" already exists`)
    const tableColumns = await queryInterface.describeTable('plugins')
    for (const [name, column] of Object.entries(columns)) {
      if (tableColumns[name]) continue
      logger.info(`${loggerPrefix} adding column "${name}" to table "plugins"`)
      await queryInterface.addColumn('plugins', name, column)
    }
  } else {
    logger.info(`${loggerPrefix} creating table "plugins"`)
    await queryInterface.createTable('plugins', columns)
    logger.info(`${loggerPrefix} created table "plugins"`)
  }

  if (await queryInterface.tableExists('pluginUserData')) {
    logger.info(`${loggerPrefix} table "pluginUserData" already exists`)
  } else {
    logger.info(`${loggerPrefix} creating table "pluginUserData"`)
    await queryInterface.createTable('pluginUserData', getPluginUserDataColumns(DataTypes))
    await queryInterface.addIndex('pluginUserData', ['pluginId', 'userId'], { name: 'plugin_user_data_plugin_id_user_id', unique: true })
    logger.info(`${loggerPrefix} created table "pluginUserData"`)
  }

  logger.info(`${loggerPrefix} UPGRADE END: ${migrationName}`)
}

/**
 * This downward migration drops the pluginUserData and plugins tables.
 *
 * @param {MigrationOptions} options - an object containing the migration context.
 * @returns {Promise<void>} - A promise that resolves when the migration is complete.
 */
async function down({ context: { queryInterface, logger } }) {
  logger.info(`${loggerPrefix} DOWNGRADE BEGIN: ${migrationName}`)

  if (await queryInterface.tableExists('pluginUserData')) {
    logger.info(`${loggerPrefix} dropping table "pluginUserData"`)
    await queryInterface.dropTable('pluginUserData')
  }
  if (await queryInterface.tableExists('plugins')) {
    logger.info(`${loggerPrefix} dropping table "plugins"`)
    await queryInterface.dropTable('plugins')
  } else {
    logger.info(`${loggerPrefix} table "plugins" does not exist`)
  }

  logger.info(`${loggerPrefix} DOWNGRADE END: ${migrationName}`)
}

module.exports = { up, down }
