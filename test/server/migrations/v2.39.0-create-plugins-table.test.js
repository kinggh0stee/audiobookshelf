const { expect } = require('chai')
const sinon = require('sinon')
const { Sequelize } = require('sequelize')

const { up, down } = require('../../../server/migrations/v2.39.0-create-plugins-table')
const Plugin = require('../../../server/models/Plugin')

describe('Migration v2.39.0-create-plugins-table', () => {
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
      expect(Object.keys(columns)).to.have.members(['id', 'name', 'version', 'config', 'extraData', 'createdAt', 'updatedAt'])

      Plugin.init(sequelize)
      const id = 'e6205690-916c-4add-9a2b-2548266996ef'
      await Plugin.create({ id, name: 'example', version: '1.0.0', config: { enable: true } })
      const plugin = await Plugin.findByPk(id)
      expect(plugin.config).to.deep.equal({ enable: true })

      expect(logger.info.calledWith('[2.39.0 migration] UPGRADE BEGIN: 2.39.0-create-plugins-table')).to.be.true
      expect(logger.info.calledWith('[2.39.0 migration] UPGRADE END: 2.39.0-create-plugins-table')).to.be.true
    })

    it('should be idempotent', async () => {
      await up({ context: { queryInterface, logger } })
      await up({ context: { queryInterface, logger } })

      expect(await queryInterface.tableExists('plugins')).to.be.true
      expect(logger.info.calledWith('[2.39.0 migration] table "plugins" already exists')).to.be.true
    })
  })

  describe('down', () => {
    it('should drop the plugins table and be idempotent', async () => {
      await up({ context: { queryInterface, logger } })
      await down({ context: { queryInterface, logger } })
      expect(await queryInterface.tableExists('plugins')).to.be.false

      await down({ context: { queryInterface, logger } })
      expect(logger.info.calledWith('[2.39.0 migration] table "plugins" does not exist')).to.be.true
    })
  })
})
