const { expect } = require('chai')
const sinon = require('sinon')
const { Sequelize } = require('sequelize')

const { up, down } = require('../../../server/migrations/v2.40.0-create-plugins-table')
const Plugin = require('../../../server/models/Plugin')
const PluginUserData = require('../../../server/models/PluginUserData')
const User = require('../../../server/models/User')

describe('Migration v2.40.0-create-plugins-table', () => {
  let sequelize
  let queryInterface
  let logger

  beforeEach(() => {
    sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    queryInterface = sequelize.getQueryInterface()
    logger = {
      info: sinon.stub(),
      error: sinon.stub()
    }
  })

  afterEach(async () => {
    await sequelize.close()
  })

  describe('up', () => {
    it('should create a plugins table the Plugin model can use', async () => {
      await up({ context: { queryInterface, logger } })

      expect(await queryInterface.tableExists('plugins')).to.be.true
      const columns = await queryInterface.describeTable('plugins')
      expect(Object.keys(columns)).to.have.members(['id', 'name', 'version', 'config', 'extraData', 'isEnabled', 'approvedHash', 'source', 'jobState', 'signingKey', 'createdAt', 'updatedAt'])

      Plugin.init(sequelize)
      expect(Object.keys(columns)).to.have.members(Object.keys(Plugin.getAttributes()))
      const id = 'e6205690-916c-4add-9a2b-2548266996ef'
      await Plugin.create({ id, name: 'example', version: '1.0.0', config: { enable: true }, source: { type: 'repository' } })
      const plugin = await Plugin.findByPk(id)
      expect(plugin.config).to.deep.equal({ enable: true })
      expect(plugin.source).to.deep.equal({ type: 'repository' })
      expect(plugin.isEnabled).to.be.false

      expect(logger.info.calledWith('[2.40.0 migration] UPGRADE BEGIN: 2.40.0-create-plugins-table')).to.be.true
      expect(logger.info.calledWith('[2.40.0 migration] UPGRADE END: 2.40.0-create-plugins-table')).to.be.true
    })

    it('should add missing columns to a plugins table made by a development version', async () => {
      const DataTypes = sequelize.Sequelize.DataTypes
      await queryInterface.createTable('plugins', {
        id: { type: DataTypes.UUID, primaryKey: true },
        name: DataTypes.STRING,
        version: DataTypes.STRING,
        config: DataTypes.JSON,
        extraData: DataTypes.JSON,
        createdAt: { type: DataTypes.DATE, allowNull: false },
        updatedAt: { type: DataTypes.DATE, allowNull: false }
      })
      await queryInterface.bulkInsert('plugins', [{ id: 'e6205690-916c-4add-9a2b-2548266996ef', name: 'old', version: '1.0.0', createdAt: new Date(), updatedAt: new Date() }])

      await up({ context: { queryInterface, logger } })

      const columns = await queryInterface.describeTable('plugins')
      expect(Object.keys(columns)).to.include.members(['isEnabled', 'approvedHash', 'source', 'jobState', 'signingKey'])
      Plugin.init(sequelize)
      const plugin = await Plugin.findByPk('e6205690-916c-4add-9a2b-2548266996ef')
      expect(plugin.isEnabled).to.be.false
      expect(plugin.approvedHash).to.be.null
    })

    it('Plugin.addMissingColumns should add the same columns', async () => {
      const DataTypes = sequelize.Sequelize.DataTypes
      await queryInterface.createTable('plugins', {
        id: { type: DataTypes.UUID, primaryKey: true },
        name: DataTypes.STRING,
        createdAt: { type: DataTypes.DATE, allowNull: false },
        updatedAt: { type: DataTypes.DATE, allowNull: false }
      })
      Plugin.init(sequelize)
      expect(await Plugin.addMissingColumns()).to.have.members(['version', 'config', 'extraData', 'isEnabled', 'approvedHash', 'source', 'jobState', 'signingKey'])
      expect(await Plugin.addMissingColumns()).to.deep.equal([])
    })

    it('should create the pluginUserData table the PluginUserData model can use', async () => {
      await up({ context: { queryInterface, logger } })

      expect(await queryInterface.tableExists('pluginUserData')).to.be.true
      const columns = await queryInterface.describeTable('pluginUserData')
      expect(Object.keys(columns)).to.have.members(['id', 'config', 'storage', 'createdAt', 'updatedAt', 'pluginId', 'userId'])

      // The models must match the table, and syncing them must not add a second index
      User.init(sequelize)
      Plugin.init(sequelize)
      PluginUserData.init(sequelize)
      expect(Object.keys(columns)).to.have.members(Object.keys(PluginUserData.getAttributes()))
      await sequelize.sync()
      const indexes = (await queryInterface.showIndex('pluginUserData')).filter((index) => !index.primary && !index.name.startsWith('sqlite_autoindex'))
      expect(indexes.map((index) => [index.name, index.unique, index.fields.map((field) => field.attribute)])).to.deep.equal([['plugin_user_data_plugin_id_user_id', true, ['pluginId', 'userId']]])

      const user = await User.create({ username: 'user', type: 'user', isActive: true })
      const pluginId = 'e6205690-916c-4add-9a2b-2548266996ef'
      await Plugin.create({ id: pluginId, name: 'example', version: '1.0.0' })
      await PluginUserData.create({ pluginId, userId: user.id, config: { token: 'x' } })
      let rejected = false
      await PluginUserData.create({ pluginId, userId: user.id }).catch(() => (rejected = true))
      expect(rejected, 'a second row for the same plugin and user').to.be.true

      // Rows are deleted with their user
      await user.destroy()
      expect(await PluginUserData.count()).to.equal(0)
    })

    it('should be idempotent', async () => {
      await up({ context: { queryInterface, logger } })
      await up({ context: { queryInterface, logger } })

      expect(await queryInterface.tableExists('plugins')).to.be.true
      expect(await queryInterface.tableExists('pluginUserData')).to.be.true
      expect(logger.info.calledWith('[2.40.0 migration] table "plugins" already exists')).to.be.true
      expect(logger.info.calledWith('[2.40.0 migration] table "pluginUserData" already exists')).to.be.true
    })
  })

  describe('down', () => {
    it('should drop the plugins tables and be idempotent', async () => {
      await up({ context: { queryInterface, logger } })
      await down({ context: { queryInterface, logger } })
      expect(await queryInterface.tableExists('plugins')).to.be.false
      expect(await queryInterface.tableExists('pluginUserData')).to.be.false

      await down({ context: { queryInterface, logger } })
      expect(logger.info.calledWith('[2.40.0 migration] table "plugins" does not exist')).to.be.true
    })
  })
})
