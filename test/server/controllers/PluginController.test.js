const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const PluginManager = require('../../../server/managers/PluginManager')
const PluginController = require('../../../server/controllers/PluginController')
const PluginInstallManager = require('../../../server/managers/PluginInstallManager')
const { validatePluginManifest } = require('../../../server/utils/pluginManifest')

const PLUGIN_ID = 'e6205690-916c-4add-9a2b-2548266996ef'
const PLUGIN_ID_UNKNOWN = '6d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6'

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
    const pluginModule = { init: () => {}, onAction, onConfigSave }
    plugin = {
      dirname: 'example',
      path: '/plugins/example',
      isDev: false,
      manifest,
      module: pluginModule,
      hooks: new Set(Object.keys(pluginModule)),
      process: null,
      crashTimes: [],
      restartTimer: null,
      instance: await Database.pluginModel.create({ id: PLUGIN_ID, name: 'example', version: '1.0.0', config: null, isEnabled: true, approvedHash: 'a'.repeat(64) }),
      hash: 'a'.repeat(64),
      status: 'running',
      error: null,
      subscriptions: [],
      runId: 1,
      jobTasks: [],
      runningJobs: new Map(),
      hookControllers: new Set()
    }
    PluginManager.enabled = true
    PluginManager.pluginsPath = '/plugins'
    PluginManager.loadError = null
    PluginManager.plugins = [plugin, { dirname: 'broken', path: '/plugins/broken', isDev: false, manifest: null, module: null, instance: null, hash: null, status: 'failed', error: 'manifest.json not found', subscriptions: [], runId: 0, jobTasks: [], runningJobs: new Map(), hookControllers: new Set(), hooks: new Set(), process: null, crashTimes: [], restartTimer: null }]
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

    it('should say what plugins can add to clients', async () => {
      const res = makeRes()
      await PluginController.getExtensions({ user, query: {} }, res)
      expect(res.body.capabilities).to.deep.equal(PluginManager.getCapabilities())
      expect(res.body.capabilities.extensionTargets).to.include('item.detail.actions')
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
      expect(res.body.devPluginsWatched).to.be.false
    })

    it('should say whether development plugins reload when their files change', async () => {
      PluginManager.devPluginsPath = '/dev-plugins'
      PluginManager.devWatcher = { close: () => {} }
      try {
        const res = makeRes()
        await PluginController.getAll({ user: adminUser }, res)
        expect(res.body.devPluginsPath).to.equal('/dev-plugins')
        expect(res.body.devPluginsWatched).to.be.true
      } finally {
        PluginManager.devPluginsPath = null
        PluginManager.devWatcher = null
      }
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

  describe('logs', () => {
    afterEach(() => PluginManager.logs.clearAll())

    it('should give the plugin log lines, or only newer ones', async () => {
      const first = PluginManager.logs.add(PLUGIN_ID, 'info', 'first', 'plugin')
      PluginManager.logs.add(PLUGIN_ID_UNKNOWN, 'info', 'other plugin', 'plugin')
      const second = PluginManager.logs.add(PLUGIN_ID, 'error', 'second', 'server')

      let res = makeRes()
      await PluginController.getLogs({ user: adminUser, plugin, query: {} }, res)
      expect(res.body.entries).to.deep.equal([first, second])
      expect(res.body.maxEntries).to.equal(PluginManager.logs.maxEntries)

      res = makeRes()
      await PluginController.getLogs({ user: adminUser, plugin, query: { after: String(first.id) } }, res)
      expect(res.body.entries).to.deep.equal([second])

      res = makeRes()
      await PluginController.getLogs({ user: adminUser, plugin, query: { after: 'x' } }, res)
      expect(res.body.entries).to.have.length(2)
    })

    it('should clear the plugin log lines', async () => {
      PluginManager.logs.add(PLUGIN_ID, 'info', 'first', 'plugin')
      const res = makeRes()
      await PluginController.clearLogs({ user: adminUser, plugin }, res)
      expect(res.statusCode).to.equal(200)
      expect(PluginManager.logs.get(PLUGIN_ID)).to.deep.equal([])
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
  describe('plugin API 1 features', () => {
    const FEATURE_ID = '0f5c2a4e-3b1d-4c55-9a77-6a0d8f1c2b3e'
    /** @type {import('../../../server/managers/PluginManager').PluginEntry} */
    let featurePlugin
    let hooks
    let restrictedUser
    let otherLibrary
    let seriesId
    let explicitSeriesId
    let authorId
    let episodeId

    const makeReq = (reqUser, body) => ({ user: reqUser, params: { id: FEATURE_ID }, body })

    beforeEach(async () => {
      const { manifest, errors } = validatePluginManifest({
        id: FEATURE_ID,
        name: 'features',
        version: '1.0.0',
        apiVersion: 1,
        userConfig: { formFields: [{ name: 'token', type: 'password', label: 'Token', required: true }] },
        extensions: [
          { name: 'info', target: 'item.detail.panel', label: 'Info' },
          { name: 'seriesAction', target: 'series.actions', label: 'Series action' },
          { name: 'authorAction', target: 'author.actions', label: 'Author action' },
          { name: 'libraryAction', target: 'library.toolbar.actions', label: 'Library action' },
          { name: 'episodeAction', target: 'episode.actions', label: 'Episode action' }
        ],
        jobs: [{ name: 'sync', label: 'Sync', schedule: '0 3 * * *' }],
        routes: [
          { method: 'GET', path: '/items/:itemId', access: 'user' },
          { method: 'POST', path: '/admin', access: 'admin' }
        ]
      })
      expect(errors).to.deep.equal([])
      hooks = {
        init: () => {},
        onAction: sinon.stub().resolves({ message: 'Done' }),
        onPanel: sinon.stub().resolves({ title: 'Info', text: 'Hello' }),
        onJob: sinon.stub().resolves({ message: 'Synced' }),
        onRequest: sinon.stub().resolves({ status: 200, body: { ok: true } }),
        onUserConfigSave: sinon.stub().resolves()
      }
      featurePlugin = {
        dirname: 'features',
        path: '/plugins/features',
        isDev: false,
        manifest,
        module: hooks,
        hooks: new Set(Object.keys(hooks)),
        process: null,
        crashTimes: [],
        restartTimer: null,
        instance: await Database.pluginModel.create({ id: FEATURE_ID, name: 'features', version: '1.0.0', isEnabled: true, approvedHash: 'b'.repeat(64) }),
        hash: 'b'.repeat(64),
        status: 'running',
        error: null,
        subscriptions: [],
        runId: 1,
        jobTasks: [],
        runningJobs: new Map(),
        hookControllers: new Set()
      }
      PluginManager.plugins.push(featurePlugin)

      const library = await Database.libraryModel.findOne({ where: { name: 'Test Library' } })
      otherLibrary = await Database.libraryModel.create({ name: 'Podcasts', mediaType: 'podcast' })
      const otherFolder = await Database.libraryFolderModel.create({ path: '/podcasts', libraryId: otherLibrary.id })
      const permissions = { ...Database.userModel.getDefaultPermissionsForUserType('user'), accessAllLibraries: false, librariesAccessible: [library.id], accessExplicitContent: false }
      restrictedUser = await Database.userModel.create({ username: 'restricted', pash: 'hash', type: 'user', isActive: true, permissions, bookmarks: [], extraData: {} })

      const allowedBookId = (await Database.libraryItemModel.findByPk(allowedItemId)).mediaId
      const explicitBookId = (await Database.libraryItemModel.findByPk(explicitItemId)).mediaId
      const series = await Database.seriesModel.create({ name: 'Saga', libraryId: library.id })
      await Database.bookSeriesModel.create({ bookId: allowedBookId, seriesId: series.id, sequence: '1' })
      seriesId = series.id
      const explicitSeries = await Database.seriesModel.create({ name: 'Explicit saga', libraryId: library.id })
      await Database.bookSeriesModel.create({ bookId: explicitBookId, seriesId: explicitSeries.id, sequence: '1' })
      explicitSeriesId = explicitSeries.id
      authorId = (await Database.authorModel.create({ name: 'Writer', libraryId: library.id })).id

      const podcast = await Database.podcastModel.create({ title: 'Podcast', explicit: false, tags: [], genres: [] })
      await Database.libraryItemModel.create({ path: '/podcasts/podcast', isFile: false, libraryFiles: [], mediaId: podcast.id, mediaType: 'podcast', libraryId: otherLibrary.id, libraryFolderId: otherFolder.id })
      const audioFile = { ino: '1', duration: 60, metadata: { filename: 'ep.mp3', path: '/podcasts/podcast/ep.mp3', size: 10 } }
      episodeId = (await Database.podcastEpisodeModel.create({ title: 'Episode', podcastId: podcast.id, audioFile, chapters: [], extraData: {} })).id
    })

    describe('runAction on other targets', () => {
      it('should pass the series and the ids of its books the user can access', async () => {
        const res = makeRes()
        await PluginController.runAction(makeReq(user, { extension: 'seriesAction', entityId: seriesId }), res)
        expect(res.statusCode).to.equal(200)
        const [context, actionName, target] = hooks.onAction.firstCall.args
        expect([actionName, target]).to.deep.equal(['seriesAction', 'series.actions'])
        expect(context.series).to.include({ id: seriesId, name: 'Saga' })
        expect(context.libraryItemIds).to.deep.equal([allowedItemId])
        expect(context.libraryItem).to.be.null
        expect(context.user).to.deep.equal({ id: user.id, username: 'user', type: 'user', permissions: { update: false, delete: false, download: true, upload: false } })

        // A series with only books the user cannot access is not found
        const notFound = makeRes()
        await PluginController.runAction(makeReq(user, { extension: 'seriesAction', entityId: explicitSeriesId }), notFound)
        expect(notFound.statusCode).to.equal(404)
      })

      it('should pass authors and libraries the user can access', async () => {
        let res = makeRes()
        await PluginController.runAction(makeReq(restrictedUser, { extension: 'authorAction', entityId: authorId }), res)
        expect(res.statusCode).to.equal(200)
        expect(hooks.onAction.lastCall.args[0].author).to.include({ id: authorId, name: 'Writer' })

        const library = await Database.libraryModel.findOne({ where: { name: 'Test Library' } })
        res = makeRes()
        await PluginController.runAction(makeReq(restrictedUser, { extension: 'libraryAction', entityId: library.id }), res)
        expect(res.statusCode).to.equal(200)
        expect(hooks.onAction.lastCall.args[0].library).to.include({ id: library.id, name: 'Test Library' })
        expect(hooks.onAction.lastCall.args[0].library.folders).to.have.length(1)

        res = makeRes()
        await PluginController.runAction(makeReq(restrictedUser, { extension: 'libraryAction', entityId: otherLibrary.id }), res)
        expect(res.statusCode).to.equal(404)
      })

      it('should pass the podcast episode and its library item', async () => {
        let res = makeRes()
        await PluginController.runAction(makeReq(user, { extension: 'episodeAction', entityId: episodeId }), res)
        expect(res.statusCode).to.equal(200)
        const [context] = hooks.onAction.lastCall.args
        expect(context.episode).to.include({ id: episodeId, title: 'Episode' })
        expect(context.libraryItem.media.metadata.title).to.equal('Podcast')

        res = makeRes()
        await PluginController.runAction(makeReq(restrictedUser, { extension: 'episodeAction', entityId: episodeId }), res)
        expect(res.statusCode).to.equal(404)
        res = makeRes()
        await PluginController.runAction(makeReq(user, { extension: 'episodeAction', entityId: 'missing' }), res)
        expect(res.statusCode).to.equal(404)
      })

      it('should not run panels as actions', async () => {
        const res = makeRes()
        await PluginController.runAction(makeReq(user, { extension: 'info', entityId: allowedItemId }), res)
        expect(res.statusCode).to.equal(404)
        expect(hooks.onAction.called).to.be.false
      })
    })

    describe('getPanel', () => {
      const makePanelReq = (reqUser, extension, entityId) => ({ user: reqUser, params: { id: FEATURE_ID, extension }, query: { entityId } })

      it('should return the panel for an item the user can access', async () => {
        let res = makeRes()
        await PluginController.getPanel(makePanelReq(user, 'info', allowedItemId), res)
        expect(res.statusCode).to.equal(200)
        expect(res.body).to.deep.equal({ panel: { title: 'Info', text: 'Hello', rows: [], links: [] } })
        expect(hooks.onPanel.firstCall.args[0].libraryItem.id).to.equal(allowedItemId)

        res = makeRes()
        await PluginController.getPanel(makePanelReq(user, 'info', explicitItemId), res)
        expect(res.statusCode).to.equal(403)
        res = makeRes()
        await PluginController.getPanel(makePanelReq(user, 'seriesAction', seriesId), res)
        expect(res.statusCode).to.equal(404)
        expect(hooks.onPanel.calledOnce).to.be.true
      })
    })

    describe('handleRoute', () => {
      const makeRouteReq = (reqUser, method, path, extra = {}) => ({ user: reqUser, method, path: `/plugins/${FEATURE_ID}/routes${path}`, headers: { authorization: 'Bearer secret', cookie: 'c=1', 'x-event': 'test' }, query: {}, body: {}, ...extra })

      it('should call onRequest with the request and send its response', async () => {
        const res = makeRes()
        res.type = sinon.spy(() => res)
        await PluginController.handleRoute(makeRouteReq(user, 'GET', '/items/abc', { query: { full: '1' } }), res)
        expect(res.statusCode).to.equal(200)
        expect(res.type.calledWith('application/json')).to.be.true
        expect(res.body).to.equal('{"ok":true}')

        const [context, request] = hooks.onRequest.firstCall.args
        expect(context.user.username).to.equal('user')
        expect(request).to.deep.equal({ method: 'GET', path: '/items/abc', route: '/items/:itemId', params: { itemId: 'abc' }, query: { full: '1' }, body: {}, headers: { 'x-event': 'test' } })
      })

      it("should not pass the caller's credentials to the plugin", async () => {
        const res = makeRes()
        res.type = sinon.spy(() => res)
        const headers = { authorization: 'Bearer secret', cookie: 'c=1', 'x-refresh-token': 'refresh', 'proxy-authorization': 'Basic x', 'x-event': 'test' }
        await PluginController.handleRoute(makeRouteReq(user, 'GET', '/items/abc', { headers, query: { token: 'api-key', full: '1' } }), res)
        expect(res.statusCode).to.equal(200)
        const [, request] = hooks.onRequest.firstCall.args
        expect(request.query).to.deep.equal({ full: '1' })
        expect(request.headers).to.deep.equal({ 'x-event': 'test' })
      })

      it('should 404 for unknown routes and 403 for routes the user cannot call', async () => {
        let res = makeRes()
        await PluginController.handleRoute(makeRouteReq(user, 'GET', '/nope'), res)
        expect(res.statusCode).to.equal(404)
        res = makeRes()
        await PluginController.handleRoute({ ...makeRouteReq(user, 'GET', '/items/abc'), path: `/plugins/${PLUGIN_ID_UNKNOWN}/routes/items/abc` }, res)
        expect(res.statusCode).to.equal(404)
        res = makeRes()
        await PluginController.handleRoute(makeRouteReq(user, 'POST', '/admin'), res)
        expect(res.statusCode).to.equal(403)
        expect(hooks.onRequest.called).to.be.false

        hooks.onRequest.resolves(undefined)
        res = makeRes()
        await PluginController.handleRoute(makeRouteReq(adminUser, 'POST', '/admin'), res)
        expect(res.statusCode).to.equal(204)
      })
    })

    describe('runJob', () => {
      it('should start the job and answer before it finishes', async () => {
        let finish = null
        hooks.onJob.returns(new Promise((resolve) => (finish = resolve)))
        let res = makeRes()
        await PluginController.runJob({ user: adminUser, plugin: featurePlugin, params: { id: FEATURE_ID, jobName: 'sync' } }, res)
        expect(res.statusCode).to.equal(202)
        expect(res.body.job).to.include({ name: 'sync', isRunning: true })

        res = makeRes()
        await PluginController.runJob({ user: adminUser, plugin: featurePlugin, params: { id: FEATURE_ID, jobName: 'sync' } }, res)
        expect(res.statusCode).to.equal(409)
        res = makeRes()
        await PluginController.runJob({ user: adminUser, plugin: featurePlugin, params: { id: FEATURE_ID, jobName: 'other' } }, res)
        expect(res.statusCode).to.equal(404)

        finish({ message: 'Synced' })
        for (let i = 0; i < 100 && featurePlugin.runningJobs.size; i++) await new Promise((resolve) => setTimeout(resolve, 5))
        expect(PluginManager.getJobJSON(featurePlugin, featurePlugin.manifest.jobs[0]).lastRun).to.include({ success: true, message: 'Synced', trigger: 'manual' })
      })
    })

    describe('settings for users', () => {
      it("should save the user's settings without returning passwords", async () => {
        let res = makeRes()
        await PluginController.updateUserConfig(makeReq(user, { config: {} }), res)
        expect(res.statusCode).to.equal(400)
        expect(res.body).to.equal('"Token" is required')

        res = makeRes()
        await PluginController.updateUserConfig(makeReq(user, { config: { token: 'secret' } }), res)
        expect(res.statusCode).to.equal(200)
        expect(res.body.plugin).to.include({ id: FEATURE_ID, name: 'features' })
        expect(res.body.plugin.config).to.deep.equal({})
        expect(res.body.plugin.secretsSet).to.deep.equal(['token'])

        res = makeRes()
        await PluginController.getUserSettings({ user }, res)
        expect(res.body.plugins.map((p) => [p.id, p.secretsSet])).to.deep.equal([[FEATURE_ID, ['token']]])
        res = makeRes()
        await PluginController.getUserSettings({ user: adminUser }, res)
        expect(res.body.plugins.map((p) => [p.id, p.secretsSet])).to.deep.equal([[FEATURE_ID, []]])
      })

      it('should 404 for plugins without settings for users', async () => {
        const res = makeRes()
        await PluginController.updateUserConfig({ user, params: { id: PLUGIN_ID }, body: { config: {} } }, res)
        expect(res.statusCode).to.equal(404)
      })
    })
  })
  describe('pages', () => {
    const PAGES_ID = '3a7b9c1d-2e4f-4a6b-8c0d-1e2f3a4b5c6d'
    let pageHooks
    let rootUser

    const makeReq = (reqUser, page, extra = {}) => ({ user: reqUser, params: { id: PAGES_ID, page }, query: {}, body: {}, ...extra })

    beforeEach(async () => {
      rootUser = await Database.userModel.create({ username: 'root', pash: 'hash', type: 'root', isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType('root'), bookmarks: [], extraData: {} })
      const { manifest, errors } = validatePluginManifest({
        id: PAGES_ID,
        name: 'pages',
        version: '1.0.0',
        apiVersion: 1,
        pages: [
          { name: 'overview', label: 'Overview', access: 'user', icon: 'list' },
          { name: 'admin', label: 'Admin' },
          { name: 'root', label: 'Root', access: 'root' }
        ]
      })
      expect(errors).to.deep.equal([])
      pageHooks = {
        init: () => {},
        onPage: sinon.stub().callsFake((context, pageName, request) => ({
          title: `${pageName} for ${context.user.username} (${request.language})`,
          blocks: [
            { type: 'form', name: 'save', formFields: [{ name: 'count', type: 'number', label: 'Count', min: 1 }] },
            { type: 'buttons', buttons: [{ name: 'go', label: 'Go', data: { from: 'page' } }] }
          ]
        })),
        onPageAction: sinon.stub().resolves({ message: 'Saved' })
      }
      PluginManager.plugins.push({
        dirname: 'pages',
        path: '/plugins/pages',
        isDev: false,
        manifest,
        module: pageHooks,
        hooks: new Set(Object.keys(pageHooks)),
        process: null,
        crashTimes: [],
        restartTimer: null,
        instance: await Database.pluginModel.create({ id: PAGES_ID, name: 'pages', version: '1.0.0', isEnabled: true, approvedHash: 'c'.repeat(64) }),
        hash: 'c'.repeat(64),
        status: 'running',
        error: null,
        subscriptions: [],
        runId: 1,
        jobTasks: [],
        runningJobs: new Map(),
        hookControllers: new Set()
      })
    })

    it('should give the page content to users the page is for', async () => {
      let res = makeRes()
      await PluginController.getPage(makeReq(user, 'overview', { query: { language: 'de' } }), res)
      expect(res.statusCode).to.equal(200)
      expect(res.body.plugin).to.deep.equal({ id: PAGES_ID, name: 'pages' })
      expect(res.body.page).to.deep.equal({ name: 'overview', label: 'Overview', labelKey: null, icon: 'list' })
      expect(res.body.content.title).to.equal('overview for user (de)')
      expect(res.body.content.blocks.map((block) => block.type)).to.deep.equal(['form', 'buttons'])

      // Apps send lang, as for the extensions
      res = makeRes()
      await PluginController.getPage(makeReq(user, 'overview', { query: { lang: 'pt-BR' } }), res)
      expect(res.body.content.title).to.equal('overview for user (pt-br)')
      res = makeRes()
      await PluginController.getPage(makeReq(user, 'overview', { query: { lang: ['de'] } }), res)
      expect(res.body.content.title).to.equal('overview for user (null)')

      res = makeRes()
      await PluginController.getPage(makeReq(user, 'admin'), res)
      expect(res.statusCode).to.equal(403)
      res = makeRes()
      await PluginController.getPage(makeReq(adminUser, 'admin'), res)
      expect(res.statusCode).to.equal(200)
      res = makeRes()
      await PluginController.getPage(makeReq(adminUser, 'root'), res)
      expect(res.statusCode).to.equal(403)
      res = makeRes()
      await PluginController.getPage(makeReq(rootUser, 'root'), res)
      expect(res.statusCode).to.equal(200)
      res = makeRes()
      await PluginController.getPage(makeReq(rootUser, 'missing'), res)
      expect(res.statusCode).to.equal(404)
      expect(res.body).to.equal('Plugin page not found')
    })

    it('should not open pages of plugins that are not running', async () => {
      PluginManager.getPlugin(PAGES_ID).status = 'disabled'
      const res = makeRes()
      await PluginController.getPage(makeReq(rootUser, 'overview'), res)
      expect(res.statusCode).to.equal(404)
    })

    it('should run page actions with checked values', async () => {
      let res = makeRes()
      await PluginController.runPageAction(makeReq(user, 'overview', { body: { action: 'save', values: { count: 0 } } }), res)
      expect(res.statusCode).to.equal(400)
      expect(res.body).to.equal('"Count" must be at least 1')
      expect(pageHooks.onPageAction.called).to.be.false

      res = makeRes()
      await PluginController.runPageAction(makeReq(user, 'overview', { body: { action: 'save', values: { count: '3' } } }), res)
      expect(res.statusCode).to.equal(200)
      expect(res.body).to.deep.equal({ message: 'Saved' })
      const [context, pageName, action, data] = pageHooks.onPageAction.lastCall.args
      expect([pageName, action, data]).to.deep.equal(['overview', 'save', { count: 3 }])
      expect(context.user).to.deep.equal({ id: user.id, username: 'user', type: 'user', permissions: { update: false, delete: false, download: true, upload: false } })

      res = makeRes()
      await PluginController.runPageAction(makeReq(user, 'overview', { body: { action: 'go', values: { from: 'client' }, lang: 'fr' } }), res)
      expect(res.statusCode).to.equal(200)
      expect(pageHooks.onPageAction.lastCall.args[3]).to.deep.equal({ from: 'page' })
      expect(pageHooks.onPage.lastCall.args[2]).to.deep.equal({ language: 'fr' })

      res = makeRes()
      await PluginController.runPageAction(makeReq(user, 'overview', { body: { action: 'delete' } }), res)
      expect(res.statusCode).to.equal(404)
      res = makeRes()
      await PluginController.runPageAction(makeReq(user, 'admin', { body: { action: 'go' } }), res)
      expect(res.statusCode).to.equal(403)
    })

    it('should send errors of the plugin as status codes', async () => {
      pageHooks.onPageAction.resolves({ error: 'Not now' })
      let res = makeRes()
      await PluginController.runPageAction(makeReq(user, 'overview', { body: { action: 'go' } }), res)
      expect(res.statusCode).to.equal(400)
      expect(res.body).to.equal('Not now')

      pageHooks.onPageAction.rejects(new Error('boom'))
      res = makeRes()
      await PluginController.runPageAction(makeReq(user, 'overview', { body: { action: 'go' } }), res)
      expect(res.statusCode).to.equal(500)
      expect(res.body).to.equal('Plugin page action failed')

      pageHooks.onPage.returns({ blocks: 'not an array' })
      res = makeRes()
      await PluginController.getPage(makeReq(user, 'overview'), res)
      expect(res.statusCode).to.equal(500)
      expect(res.body).to.equal('Plugin returned an invalid page')
    })
  })

  describe('install from a zip or a link', () => {
    const stagedJSON = { id: 'staged-1', pluginId: PLUGIN_ID, name: 'Zip plugin', version: '1.0.0' }

    it('should stage a plugin from a link', async () => {
      const stage = sinon.stub(PluginInstallManager, 'stageFromUrl').resolves({ id: 'staged-1' })
      sinon.stub(PluginInstallManager, 'toStagedJSON').returns(stagedJSON)
      const res = makeRes()
      await PluginController.stageFromUrl({ user: adminUser, body: { url: 'https://example.com/p.zip' } }, res)
      expect(stage.calledOnceWithExactly('https://example.com/p.zip')).to.be.true
      expect(res.body).to.deep.equal({ staged: stagedJSON })
    })

    it('should send plugin errors with their status', async () => {
      sinon.stub(PluginInstallManager, 'stageFromUrl').rejects(new PluginManager.PluginError(400, 'The link is not a valid URL'))
      const res = makeRes()
      await PluginController.stageFromUrl({ user: adminUser, body: {} }, res)
      expect(res.statusCode).to.equal(400)
      expect(res.body).to.equal('The link is not a valid URL')
    })

    it('should stage one uploaded file and refuse more', async () => {
      const stage = sinon.stub(PluginInstallManager, 'stageFromUpload').resolves({ id: 'staged-1' })
      sinon.stub(PluginInstallManager, 'toStagedJSON').returns(stagedJSON)
      const file = { tempFilePath: '/nonexistent/tmp-1', name: 'p.zip', size: 10 }
      let res = makeRes()
      await PluginController.stageFromUpload({ user: adminUser, files: { file } }, res)
      expect(stage.calledOnceWithExactly(file)).to.be.true
      expect(res.body).to.deep.equal({ staged: stagedJSON })

      stage.resetHistory()
      res = makeRes()
      await PluginController.stageFromUpload({ user: adminUser, files: { file: [file, file] } }, res)
      expect(res.statusCode).to.equal(400)
      expect(res.body).to.equal('Upload one plugin zip file')
      expect(stage.called).to.be.false

      res = makeRes()
      await PluginController.stageFromUpload({ user: adminUser, files: { file, other: { tempFilePath: '/nonexistent/tmp-2' } } }, res)
      expect(res.statusCode).to.equal(400)
      expect(stage.called).to.be.false
    })

    it('should install a staged plugin with the permissions that were shown', async () => {
      const install = sinon.stub(PluginInstallManager, 'installStaged').resolves({ plugin, message: null, needsApproval: false })
      const res = makeRes()
      await PluginController.installStaged({ user: adminUser, params: { stagedId: 'staged-1' }, body: { permissions: { users: true } } }, res)
      expect(install.calledOnceWithExactly('staged-1', { users: true })).to.be.true
      expect(res.body.needsApproval).to.be.false
      expect(res.body.message).to.be.null
      expect(res.body.plugin.id).to.equal(PLUGIN_ID)

      install.resetHistory()
      await PluginController.installStaged({ user: adminUser, params: { stagedId: 'staged-1' }, body: {} }, makeRes())
      expect(install.calledOnceWithExactly('staged-1', null)).to.be.true
    })

    it('should answer 404 for a staged plugin that is gone', async () => {
      const res = makeRes()
      await PluginController.installStaged({ user: adminUser, params: { stagedId: 'missing' }, body: {} }, res)
      expect(res.statusCode).to.equal(404)
      expect(res.body).to.equal('This plugin was not found. Upload it or enter its link again.')
    })

    it('should discard a staged plugin', async () => {
      const discard = sinon.stub(PluginInstallManager, 'discard')
      discard.withArgs('staged-1').resolves(true)
      discard.resolves(false)
      let res = makeRes()
      await PluginController.discardStaged({ user: adminUser, params: { stagedId: 'staged-1' } }, res)
      expect(res.statusCode).to.equal(200)
      res = makeRes()
      await PluginController.discardStaged({ user: adminUser, params: { stagedId: 'other' } }, res)
      expect(res.statusCode).to.equal(404)
    })
  })
})
