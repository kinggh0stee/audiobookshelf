const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

// Database requires Auth and Auth requires Database. Auth first, as in Server.js, so the modules it loads get the whole Database.
// When another test file loaded Database first, Auth kept an empty Database: load it again now that Database is loaded
require('../../server/Auth')
const Database = require('../../server/Database')
delete require.cache[require.resolve('../../server/Auth')]
const Auth = require('../../server/Auth')
const PluginManager = require('../../server/managers/PluginManager')
const ServerSettings = require('../../server/objects/settings/ServerSettings')
const EmailSettings = require('../../server/objects/settings/EmailSettings')

describe('Auth', () => {
  describe('getUserLoginResponsePayload', () => {
    let user
    let metadataPath

    beforeEach(async () => {
      global.ServerSettings = {}
      metadataPath = global.MetadataPath
      global.MetadataPath = '/metadata'
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()
      Database.serverSettings = new ServerSettings()
      Database.emailSettings = new EmailSettings()
      user = await Database.userModel.create({ username: 'reader', pash: 'hash', type: 'user', isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType('user'), bookmarks: [], extraData: {} })
    })

    afterEach(async () => {
      sinon.restore()
      PluginManager.enabled = false
      Database.serverSettings = null
      Database.emailSettings = null
      global.MetadataPath = metadataPath
      await Database.sequelize.close()
    })

    it('should include plugins and what they can add to clients only when plugins are enabled', async () => {
      PluginManager.enabled = false
      let payload = await Auth.prototype.getUserLoginResponsePayload.call({}, user)
      expect(payload.user.username).to.equal('reader')
      expect(payload).to.not.have.property('plugins')
      expect(payload).to.not.have.property('pluginCapabilities')

      PluginManager.enabled = true
      sinon.stub(PluginManager, 'getPluginsForUser').returns([])
      payload = await Auth.prototype.getUserLoginResponsePayload.call({}, user)
      expect(payload.plugins).to.deep.equal([])
      expect(payload.pluginCapabilities).to.deep.equal(PluginManager.getCapabilities())
    })
  })
})
