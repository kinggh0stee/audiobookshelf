const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const PluginManager = require('../../../server/managers/PluginManager')
const PluginController = require('../../../server/controllers/PluginController')
const { validatePluginManifest } = require('../../../server/utils/pluginManifest')

const PLUGIN_ID = 'e6205690-916c-4add-9a2b-2548266996ef'

describe('PluginController', () => {
  /** @type {import('../../../server/managers/PluginManager').PluginEntry} */
  let plugin
  let onAction
  let onConfigSave
  let allowedItemId
  let explicitItemId
  let user
  let adminUser

  function makeRes() {
    const res = {
      statusCode: 200,
      body: undefined
    }
    res.status = sinon.spy((code) => {
      res.statusCode = code
      return res
    })
    res.send = sinon.spy((body) => {
      res.body = body
      return res
    })
    res.sendStatus = sinon.spy((code) => {
      res.statusCode = code
      return res
    })
    res.json = sinon.spy((body) => {
      res.body = body
      return res
    })
    return res
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    const library = await Database.libraryModel.create({ name: 'Test Library', mediaType: 'book' })
    const libraryFolder = await Database.libraryFolderModel.create({ path: '/test-lib', libraryId: library.id })
    const createItem = async (title, explicit) => {
      const book = await Database.bookModel.create({ title, explicit, audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
      const item = await Database.libraryItemModel.create({ path: `/test-lib/${title}`, isFile: false, libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: libraryFolder.id })
      return item.id
    }
    allowedItemId = await createItem('Allowed', false)
    explicitItemId = await createItem('Explicit', true)

    const permissions = Database.userModel.getDefaultPermissionsForUserType('user')
    permissions.accessExplicitContent = false
    user = await Database.userModel.create({ username: 'user', pash: 'hash', type: 'user', isActive: true, permissions, bookmarks: [], extraData: {} })
    adminUser = await Database.userModel.create({ username: 'admin', pash: 'hash', type: 'admin', isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType('admin'), bookmarks: [], extraData: {} })

    // Load a plugin directly instead of from disk
    const { manifest } = validatePluginManifest({
      id: PLUGIN_ID,
      name: 'example',
      version: '1.0.0',
      config: { formFields: [{ name: 'address', type: 'text', label: 'Address', required: true }] },
      extensions: [
        { name: 'report', target: 'item.detail.actions', label: 'Report', prompt: { formFields: [{ name: 'reason', type: 'text', label: 'Reason' }] } },
        { name: 'adminOnly', target: 'item.detail.actions', label: 'Admin only', restrictToAccountTypes: ['admin', 'root'] }
      ]
    })
    onAction = sinon.stub().resolves({ message: 'Done' })
    onConfigSave = sinon.stub().resolves()
    plugin = {
      dirname: 'example',
      path: '/plugins/example',
      isDev: false,
      manifest,
      module: { init: () => {}, onAction, onConfigSave },
      instance: await Database.pluginModel.create({ id: PLUGIN_ID, name: 'example', version: '1.0.0', config: null, isEnabled: true, approvedHash: 'a'.repeat(64) }),
      hash: 'a'.repeat(64),
      status: 'running',
      error: null,
      subscriptions: [],
      runId: 1
    }
    PluginManager.enabled = true
    PluginManager.pluginsPath = '/plugins'
    PluginManager.loadError = null
    PluginManager.plugins = [plugin, { dirname: 'broken', path: '/plugins/broken', isDev: false, manifest: null, module: null, instance: null, hash: null, status: 'failed', error: 'manifest.json not found', subscriptions: [], runId: 0 }]
  })

  afterEach(async () => {
    sinon.restore()
    PluginManager.enabled = false
    PluginManager.plugins = []
    PluginManager.loadError = null
    await Database.sequelize.close()
  })

  describe('checkEnabled', () => {
    it('should 404 when plugins are not enabled', () => {
      PluginManager.enabled = false
      const res = makeRes()
      const next = sinon.spy()
      PluginController.checkEnabled({}, res, next)
      expect(res.statusCode).to.equal(404)
      expect(next.called).to.be.false
    })
  })

  describe('adminMiddleware', () => {
    it('should reject non-admin users', async () => {
      const res = makeRes()
      const next = sinon.spy()
      await PluginController.adminMiddleware({ user, params: {}, path: '/plugins' }, res, next)
      expect(res.statusCode).to.equal(403)
      expect(next.called).to.be.false
    })

    it('should set req.plugin for plugins with a manifest and 404 otherwise', async () => {
      const req = { user: adminUser, params: { id: PLUGIN_ID } }
      const next = sinon.spy()
      await PluginController.adminMiddleware(req, makeRes(), next)
      expect(req.plugin).to.equal(plugin)
      expect(next.calledOnce).to.be.true

      const res = makeRes()
      await PluginController.adminMiddleware({ user: adminUser, params: { id: 'broken' } }, res, sinon.spy())
      expect(res.statusCode).to.equal(404)
    })
  })

  describe('rootMiddleware', () => {
    it('should only let the root user through', async () => {
      let res = makeRes()
      let next = sinon.spy()
      PluginController.rootMiddleware({ user: adminUser, path: '/plugins/install' }, res, next)
      expect(res.statusCode).to.equal(403)
      expect(next.called).to.be.false

      const rootUser = await Database.userModel.create({ username: 'root', pash: 'hash', type: 'root', isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType('root'), bookmarks: [], extraData: {} })
      res = makeRes()
      next = sinon.spy()
      PluginController.rootMiddleware({ user: rootUser, path: '/plugins/install' }, res, next)
      expect(next.calledOnce).to.be.true
    })
  })

  describe('getExtensions', () => {
    it('should return the extensions the user can use', async () => {
      const res = makeRes()
      await PluginController.getExtensions({ user }, res)
      expect(res.body.plugins).to.have.length(1)
      expect(res.body.plugins[0].extensions.map((e) => e.name)).to.deep.equal(['report'])
    })
  })

  describe('lifecycle routes', () => {
    it('should send plugin errors with their status and hide other errors', async () => {
      sinon.stub(PluginManager, 'enablePlugin').rejects(new PluginManager.PluginError(409, 'The plugin files changed'))
      let res = makeRes()
      await PluginController.enable({ user: adminUser, params: { id: PLUGIN_ID }, body: {} }, res)
      expect(res.statusCode).to.equal(409)
      expect(res.body).to.equal('The plugin files changed')

      sinon.stub(PluginManager, 'disablePlugin').rejects(new Error('EACCES: /secret/path'))
      res = makeRes()
      await PluginController.disable({ user: adminUser, params: { id: PLUGIN_ID } }, res)
      expect(res.statusCode).to.equal(500)
      expect(res.body).to.equal('Failed to disable plugin')
    })

    it('should pass the approved hash to enablePlugin and deleteData to uninstallPlugin', async () => {
      const enable = sinon.stub(PluginManager, 'enablePlugin').resolves(plugin)
      await PluginController.enable({ user: adminUser, params: { id: PLUGIN_ID }, body: { hash: 'abc' } }, makeRes())
      expect(enable.calledWith(PLUGIN_ID, { hash: 'abc' })).to.be.true

      const uninstall = sinon.stub(PluginManager, 'uninstallPlugin').resolves()
      await PluginController.uninstall({ user: adminUser, params: { id: PLUGIN_ID }, query: { deleteData: '1' } }, makeRes())
      await PluginController.uninstall({ user: adminUser, params: { id: PLUGIN_ID }, query: {} }, makeRes())
      expect(uninstall.firstCall.args).to.deep.equal([PLUGIN_ID, { deleteData: true }])
      expect(uninstall.secondCall.args).to.deep.equal([PLUGIN_ID, { deleteData: false }])
    })
  })

  describe('getAll', () => {
    it('should list every plugin including ones that failed to load', async () => {
      const res = makeRes()
      await PluginController.getAll({ user: adminUser }, res)
      expect(res.body.pluginsPath).to.equal('/plugins')
      expect(res.body.loadError).to.be.null
      expect(res.body.plugins.map((p) => [p.dirname, p.isLoaded])).to.deep.equal([
        ['example', true],
        ['broken', false]
      ])
    })

    it('should include why no plugins were loaded', async () => {
      PluginManager.plugins = []
      PluginManager.loadError = 'No plugins were loaded: the plugins folder "/plugins" overlaps the library folder "/"'
      const res = makeRes()
      await PluginController.getAll({ user: adminUser }, res)
      expect(res.body.loadError).to.equal(PluginManager.loadError)
      expect(res.body.plugins).to.deep.equal([])
    })
  })

  describe('updateConfig', () => {
    it('should 400 with validation errors', async () => {
      const res = makeRes()
      await PluginController.updateConfig({ user: adminUser, plugin, body: { config: { address: '' } } }, res)
      expect(res.statusCode).to.equal(400)
      expect(res.body).to.equal('"Address" is required')
      expect(onConfigSave.called).to.be.false
    })

    it('should save config and return the plugin', async () => {
      const res = makeRes()
      await PluginController.updateConfig({ user: adminUser, plugin, body: { config: { address: 'https://example.com' } } }, res)
      expect(res.statusCode).to.equal(200)
      expect(res.body.plugin.config).to.deep.equal({ address: 'https://example.com' })
      expect(onConfigSave.calledOnce).to.be.true
    })

    it('should 504 when the plugin does not answer in time', async () => {
      sinon.stub(PluginManager, 'hookTimeoutMs').value(20)
      onConfigSave.returns(new Promise(() => {}))
      const res = makeRes()
      await PluginController.updateConfig({ user: adminUser, plugin, body: { config: { address: 'https://example.com' } } }, res)
      expect(res.statusCode).to.equal(504)
    })
  })

  describe('runAction', () => {
    const makeReq = (reqUser, body, id = PLUGIN_ID) => ({ user: reqUser, params: { id }, body })

    it('should 404 for unknown plugins and extensions', async () => {
      let res = makeRes()
      await PluginController.runAction(makeReq(user, { extension: 'report', entityId: allowedItemId }, 'broken'), res)
      expect(res.statusCode).to.equal(404)

      res = makeRes()
      await PluginController.runAction(makeReq(user, { extension: 'missing', entityId: allowedItemId }), res)
      expect(res.statusCode).to.equal(404)
    })

    it('should 403 when the extension is restricted to other account types', async () => {
      const res = makeRes()
      await PluginController.runAction(makeReq(user, { extension: 'adminOnly', entityId: allowedItemId }), res)
      expect(res.statusCode).to.equal(403)
      expect(onAction.called).to.be.false
    })

    it('should require an accessible library item for item targets', async () => {
      let res = makeRes()
      await PluginController.runAction(makeReq(user, { extension: 'report' }), res)
      expect(res.statusCode).to.equal(400)

      res = makeRes()
      await PluginController.runAction(makeReq(user, { extension: 'report', entityId: '00000000-0000-4000-8000-000000000000' }), res)
      expect(res.statusCode).to.equal(404)

      res = makeRes()
      await PluginController.runAction(makeReq(user, { extension: 'report', entityId: explicitItemId }), res)
      expect(res.statusCode).to.equal(403)
      expect(onAction.called).to.be.false
    })

    it('should run the action with the user and library item', async () => {
      const res = makeRes()
      await PluginController.runAction(makeReq(user, { extension: 'report', entityId: allowedItemId, data: { reason: 'Bad audio' } }), res)
      expect(res.statusCode).to.equal(200)
      expect(res.body).to.deep.equal({ message: 'Done' })

      const [context, actionName, target, data] = onAction.firstCall.args
      expect(context.user.id).to.equal(user.id)
      expect(context.libraryItem.id).to.equal(allowedItemId)
      expect(actionName).to.equal('report')
      expect(target).to.equal('item.detail.actions')
      expect(data).to.deep.equal({ reason: 'Bad audio' })
    })

    it('should return plugin errors as 400 and thrown errors as 500', async () => {
      onAction.resolves({ error: 'Nope' })
      let res = makeRes()
      await PluginController.runAction(makeReq(adminUser, { extension: 'adminOnly', entityId: allowedItemId }), res)
      expect(res.statusCode).to.equal(400)
      expect(res.body).to.equal('Nope')

      onAction.rejects(new Error('secret internal details'))
      res = makeRes()
      await PluginController.runAction(makeReq(adminUser, { extension: 'adminOnly', entityId: allowedItemId }), res)
      expect(res.statusCode).to.equal(500)
      expect(res.body).to.equal('Plugin action failed')
    })
  })
})
