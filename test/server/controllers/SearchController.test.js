const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const SearchController = require('../../../server/controllers/SearchController')
const PluginManager = require('../../../server/managers/PluginManager')

describe('SearchController', () => {
  describe('getAllProviders', () => {
    const pluginProvider = { value: 'plugin-e6205690-916c-4add-9a2b-2548266996ef-catalog', text: 'Catalog' }

    beforeEach(async () => {
      global.ServerSettings = {}
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()
      await Database.customMetadataProviderModel.create({ name: 'Custom', mediaType: 'book', url: 'https://example.com' })
    })

    afterEach(async () => {
      sinon.restore()
      await Database.sequelize.close()
    })

    async function getProviders() {
      const res = { json: sinon.spy() }
      await SearchController.getAllProviders({}, res)
      return res.json.firstCall.args[0].providers
    }

    it('should list the metadata providers of running plugins after custom providers', async () => {
      sinon.stub(PluginManager, 'enabled').get(() => true)
      const getMetadataProviders = sinon.stub(PluginManager, 'getMetadataProviders').returns([pluginProvider])

      const providers = await getProviders()
      expect(getMetadataProviders.calledWith('book')).to.be.true
      expect(providers.books.slice(-2).map((p) => p.text)).to.deep.equal(['Custom', 'Catalog'])
      expect(providers.books.at(-1)).to.deep.equal(pluginProvider)
      // Covers: plugin providers come before "All"
      expect(providers.booksCovers.slice(-2).map((p) => p.value)).to.deep.equal([pluginProvider.value, 'all'])
      expect(providers.podcasts.map((p) => p.value)).to.not.include(pluginProvider.value)
    })

    it('should not ask the plugin manager when plugins are off', async () => {
      sinon.stub(PluginManager, 'enabled').get(() => false)
      const getMetadataProviders = sinon.stub(PluginManager, 'getMetadataProviders').returns([pluginProvider])

      const providers = await getProviders()
      expect(getMetadataProviders.called).to.be.false
      expect(providers.books.map((p) => p.value)).to.not.include(pluginProvider.value)
    })
  })
})
