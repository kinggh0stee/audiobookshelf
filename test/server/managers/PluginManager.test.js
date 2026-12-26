const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')
const crypto = require('crypto')
const http = require('http')
const fsExtra = require('../../../server/libs/fsExtra')
const { symlinkFolder } = require('../symlinkTestUtils')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const ServerEvents = require('../../../server/ServerEvents')
const PluginManager = require('../../../server/managers/PluginManager')
const { hashPluginFolder } = require('../../../server/utils/pluginFiles')
const { STORAGE_MAX_LENGTH } = require('../../../server/utils/pluginApi')

const PLUGIN_ID = 'e6205690-916c-4add-9a2b-2548266996ef'
const PLUGIN_ID_2 = '0f5c2a4e-3b1d-4c55-9a77-6a0d8f1c2b3e'
const randomPluginId = () => crypto.randomUUID()

/**
 * index.js used by test plugins. Records hook calls on global.__pluginTestCalls[pluginName]
 * and behaves according to global.__pluginTestBehavior[pluginName].
 */
const TEST_PLUGIN_INDEX = `
const name = require('./manifest.json').name
const record = (hook, args) => {
  global.__pluginTestCalls = global.__pluginTestCalls || {}
  global.__pluginTestCalls[name] = global.__pluginTestCalls[name] || []
  global.__pluginTestCalls[name].push({ hook, args })
}
const behavior = (hook) => (global.__pluginTestBehavior?.[name] || {})[hook]

module.exports.init = async (context) => {
  record('init', [context])
  if (behavior('init') === 'throw') throw new Error('init exploded')
  if (behavior('init') === 'hang') return new Promise(() => {})
  if (behavior('init') === 'subscribeUnknown') context.events.on('no.such.event', () => {})
  // Plugins with apiVersion 1 get context.events
  if (context.events) {
    context.events.on('libraryItem.added', async (payload) => {
      record('libraryItem.added', [payload])
      payload.libraryItem.title = 'changed by ' + name
      if (behavior('handler') === 'throw') throw new Error('handler exploded')
    })
  }
}
module.exports.shutdown = async (context) => {
  record('shutdown', [context])
  if (behavior('shutdown') === 'hang') return new Promise(() => {})
  if (behavior('shutdown') === 'throw') throw new Error('shutdown exploded')
}
module.exports.onAction = async (context, actionName, target, data) => {
  record('onAction', [context, actionName, target, data])
  const b = behavior('onAction')
  if (b === 'throw') throw new Error('action exploded')
  if (b === 'hang') return new Promise(() => {})
  if (b) return b
}
module.exports.onConfigSave = async (context, config) => {
  record('onConfigSave', [context, config])
  const b = behavior('onConfigSave')
  if (b === 'throw') throw new Error('config exploded')
  if (b) return b
}
`

function exampleManifest(overrides = {}) {
  return {
    id: PLUGIN_ID,
    name: 'example',
    version: '1.0.0',
    description: 'An example plugin',
    config: {
      formFields: [
        { name: 'requestAddress', type: 'text', label: 'Request address' },
        { name: 'enable', type: 'checkbox', label: 'Enable', default: true }
      ]
    },
    extensions: [
      {
        name: 'report',
        target: 'item.detail.actions',
        label: 'Report',
        prompt: { formFields: [{ name: 'reason', type: 'text', label: 'Reason', required: true }] }
      },
      { name: 'adminOnly', target: 'item.detail.actions', label: 'Admin only', restrictToAccountTypes: ['admin', 'root'] }
    ],
    ...overrides
  }
}

describe('PluginManager', () => {
  /** @type {string} */
  let pluginsPath

  /**
   * Write a plugin folder. Unless approve is false, also approve and enable it in the db, as the root user would.
   *
   * @param {string} dirname
   * @param {Object|string|null} manifest
   * @param {string|null} [indexJs]
   * @param {Object} [options]
   * @param {boolean} [options.approve]
   * @param {string} [options.basePath]
   */
  async function writePlugin(dirname, manifest, indexJs = TEST_PLUGIN_INDEX, { approve = true, basePath = pluginsPath } = {}) {
    const dir = Path.join(basePath, dirname)
    await fs.mkdir(dir, { recursive: true })
    if (manifest !== null) {
      await fs.writeFile(Path.join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
    }
    if (indexJs !== null) {
      await fs.writeFile(Path.join(dir, 'index.js'), indexJs)
    }
    if (approve && typeof manifest?.id === 'string' && /^[0-9a-f-]{36}$/.test(manifest.id)) {
      await approveInDb(manifest.id, await hashPluginFolder(dir))
    }
    return dir
  }

  async function approveInDb(id, approvedHash, values = {}) {
    const record = await Database.pluginModel.findByPk(id)
    if (record) {
      record.set({ approvedHash, isEnabled: true, ...values })
      await record.save()
    } else {
      await Database.pluginModel.create({ id, name: 'unknown', version: '0.0.0', approvedHash, isEnabled: true, ...values })
    }
  }

  const calls = (name, hook) => (global.__pluginTestCalls?.[name] || []).filter((c) => !hook || c.hook === hook)
  /** Wait for server event handlers, which run after the event */
  const flushEvents = () => new Promise((resolve) => setTimeout(resolve, 20))

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    // Unique dir per test so require() does not return cached plugin modules
    pluginsPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugins-test-'))
    global.__pluginTestCalls = {}
    global.__pluginTestBehavior = {}

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(async () => {
    await PluginManager.init({ enabled: false })
    sinon.restore()
    await fs.rm(pluginsPath, { recursive: true, force: true })
    await Database.sequelize.close()
    delete global.__pluginTestCalls
    delete global.__pluginTestBehavior
  })

  describe('init', () => {
    it('should not load plugins when not enabled', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: false })

      expect(PluginManager.enabled).to.be.false
      expect(PluginManager.plugins).to.deep.equal([])
      expect(calls('example')).to.have.length(0)
    })

    it('should load a valid plugin, create its db record with default config and call init with context', async () => {
      const podcastManager = {}
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: true, podcastManager })

      expect(PluginManager.loadedPlugins).to.have.length(1)
      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
      expect(plugin.error).to.be.null
      expect(plugin.status).to.equal('running')
      expect(plugin.dirname).to.equal('example')

      const record = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(record.name).to.equal('example')
      expect(record.version).to.equal('1.0.0')
      expect(record.config).to.deep.equal({ enable: true })

      const initCalls = calls('example', 'init')
      expect(initCalls).to.have.length(1)
      const context = initCalls[0].args[0]
      expect(context.Database).to.equal(Database)
      expect(context.Logger).to.equal(Logger)
      expect(context.PodcastManager).to.equal(podcastManager)
      expect(context.pluginInstance.id).to.equal(PLUGIN_ID)
      expect(context.manifest.name).to.equal('example')
      expect(context.pluginPath).to.equal(Path.join(pluginsPath, 'example'))
    })

    it('should keep saved config and fill in new defaults on restart', async () => {
      await Database.pluginModel.create({ id: PLUGIN_ID, name: 'example', version: '0.9.0', config: { requestAddress: 'https://example.com', internal: 1 } })
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: true })

      const record = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(record.version).to.equal('1.0.0')
      expect(record.config).to.deep.equal({ enable: true, requestAddress: 'https://example.com', internal: 1 })
    })

    it('should report plugins that fail to load without affecting other plugins', async () => {
      await writePlugin('a-no-manifest', null)
      await writePlugin('b-no-index', exampleManifest({ id: randomPluginId() }), null)
      await writePlugin('c-bad-json', '{ not json')
      await writePlugin('d-invalid-manifest', exampleManifest({ id: 'not-a-uuid' }))
      await writePlugin('e-no-init', exampleManifest({ id: randomPluginId() }), 'module.exports = {}')
      await writePlugin('f-syntax-error', exampleManifest({ id: randomPluginId() }), 'module.exports = {')
      await writePlugin('g-server-version', exampleManifest({ id: randomPluginId(), requiredServerVersion: '>=99.0.0' }))
      await writePlugin('h-no-onaction', exampleManifest({ id: randomPluginId() }), 'module.exports.init = () => {}')
      await writePlugin('i-api-version', exampleManifest({ id: randomPluginId(), apiVersion: 99 }))
      await writePlugin('z-valid', exampleManifest())
      await fs.writeFile(Path.join(pluginsPath, 'not-a-folder.txt'), 'ignored')

      await PluginManager.init({ pluginsPath, enabled: true })

      expect(PluginManager.plugins.map((p) => p.dirname)).to.deep.equal(['a-no-manifest', 'b-no-index', 'c-bad-json', 'd-invalid-manifest', 'e-no-init', 'f-syntax-error', 'g-server-version', 'h-no-onaction', 'i-api-version', 'z-valid'])
      const errors = Object.fromEntries(PluginManager.plugins.map((p) => [p.dirname, p.error]))
      expect(errors['a-no-manifest']).to.equal('manifest.json not found')
      expect(errors['b-no-index']).to.equal('index.js not found')
      expect(errors['c-bad-json']).to.match(/not valid JSON/)
      expect(errors['d-invalid-manifest']).to.match(/"id" must be a UUID/)
      expect(errors['e-no-init']).to.match(/must export an "init" function/)
      expect(errors['f-syntax-error']).to.be.a('string')
      expect(errors['g-server-version']).to.match(/Requires server version/)
      expect(errors['h-no-onaction']).to.match(/"onAction"/)
      expect(errors['i-api-version']).to.match(/"apiVersion" 99 is not supported/)
      expect(errors['z-valid']).to.be.null

      expect(PluginManager.loadedPlugins.map((p) => p.dirname)).to.deep.equal(['z-valid'])
      expect(PluginManager.plugins.filter((p) => p.dirname !== 'z-valid').every((p) => p.status === 'failed')).to.be.true
    })

    it('should reject a second plugin with the same id', async () => {
      await writePlugin('first', exampleManifest())
      await writePlugin('second', exampleManifest({ name: 'example-copy' }), TEST_PLUGIN_INDEX, { approve: false })
      await PluginManager.init({ pluginsPath, enabled: true })

      expect(PluginManager.loadedPlugins.map((p) => p.dirname)).to.deep.equal(['first'])
      expect(PluginManager.plugins[1].error).to.equal(`A plugin with id "${PLUGIN_ID}" is already in "${Path.join(pluginsPath, 'first')}"`)
    })

    it('should mark a plugin as failed when its init throws and keep loading others', async () => {
      global.__pluginTestBehavior = { broken: { init: 'throw' } }
      await writePlugin('broken', exampleManifest({ name: 'broken' }))
      await writePlugin('working', exampleManifest({ id: PLUGIN_ID_2, name: 'working' }))
      await PluginManager.init({ pluginsPath, enabled: true })

      const broken = PluginManager.plugins.find((p) => p.dirname === 'broken')
      expect(broken.error).to.equal('init failed: init exploded')
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID)).to.be.null
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID_2)).to.not.be.null
    })

    it('should mark a plugin as failed when its init does not finish in time and keep loading others', async () => {
      global.__pluginTestBehavior = { hanging: { init: 'hang' } }
      await writePlugin('hanging', exampleManifest({ name: 'hanging' }))
      await writePlugin('working', exampleManifest({ id: PLUGIN_ID_2, name: 'working' }))
      await PluginManager.init({ pluginsPath, enabled: true, initTimeoutMs: 50 })

      const hanging = PluginManager.plugins.find((p) => p.dirname === 'hanging')
      expect(hanging.error).to.equal('init failed: timed out after 0.05 seconds')
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID)).to.be.null
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID_2)).to.not.be.null
    })
  })

  describe('plugins written for the #3745 draft', () => {
    // Conventions from the draft: the manifest has localization keys and releases, onAction and onConfigSave
    // return true or { error }, and onConfigSave saves the config itself
    const DRAFT_STYLE_INDEX = `
module.exports.init = async (context) => {
  if (!context.pluginInstance.config) {
    context.pluginInstance.config = { requestAddress: '', enable: false }
    await context.pluginInstance.save()
  }
}
module.exports.onAction = async (context, actionName, target, data) => {
  return true
}
module.exports.onConfigSave = async (context, config) => {
  if (!config.requestAddress || typeof config.requestAddress !== 'string') {
    return { error: 'Invalid request address' }
  }
  context.pluginInstance.config = { requestAddress: config.requestAddress, enable: config.enable }
  await context.pluginInstance.save()
  return true
}
`
    const draftStyleManifest = {
      id: PLUGIN_ID,
      name: 'Example',
      version: '1.0.0',
      owner: 'someone',
      description: 'This is an example plugin',
      descriptionKey: 'ExamplePluginDescription',
      extensions: [{ target: 'item.detail.actions', name: 'itemActionExample', label: 'Item Example Action', labelKey: 'ItemExampleAction' }],
      config: {
        description: 'How to configure the plugin',
        descriptionKey: 'ExamplePluginConfigurationDescription',
        formFields: [
          { name: 'requestAddress', label: 'Request Address', labelKey: 'LabelRequestAddress', type: 'text' },
          { name: 'enable', label: 'Enable', labelKey: 'LabelEnable', type: 'checkbox' }
        ]
      },
      localization: { de: { ExamplePluginDescription: 'Dies ist ein Beispiel-Plugin' } },
      releases: [{ version: '1.0.0', changelog: 'Initial release', timestamp: '2022-01-01T00:00:00Z', downloadUrl: '' }]
    }

    it('should load, run actions and save config', async () => {
      await writePlugin('Example', draftStyleManifest, DRAFT_STYLE_INDEX)
      await PluginManager.init({ pluginsPath, enabled: true })

      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
      expect(plugin).to.not.be.null
      expect(plugin.manifest.owner).to.equal('someone')

      const extension = PluginManager.getExtension(plugin, 'itemActionExample')
      expect(await PluginManager.runAction(plugin, extension, { user: { username: 'user', type: 'user' } }, {})).to.deep.equal({ success: true, message: null })

      expect(await PluginManager.saveConfig(plugin, { requestAddress: '', enable: true })).to.deep.equal({ success: false, message: 'Invalid request address' })
      expect(await PluginManager.saveConfig(plugin, { requestAddress: 'https://example.com', enable: true })).to.deep.equal({ success: true, message: null })
      const record = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(record.config).to.deep.equal({ requestAddress: 'https://example.com', enable: true })
    })
  })

  describe('library folder overlap', () => {
    async function addLibraryFolder(path) {
      const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
      await Database.libraryFolderModel.create({ path, libraryId: library.id })
    }

    async function expectNoPluginsLoaded(libraryFolderPath) {
      await PluginManager.init({ pluginsPath, enabled: true })

      expect(PluginManager.plugins).to.deep.equal([])
      expect(PluginManager.loadError).to.include(`overlaps the library folder "${libraryFolderPath}"`)
      expect(calls('example')).to.have.length(0)
      // The test plugin was approved, but the record was not touched by loading it
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).name).to.equal('unknown')
    }

    it('should not load plugins when the plugins folder is inside a library folder', async () => {
      await writePlugin('example', exampleManifest())
      const libraryFolderPath = Path.dirname(pluginsPath)
      await addLibraryFolder(libraryFolderPath)

      await expectNoPluginsLoaded(libraryFolderPath)
    })

    it('should not load plugins when the plugins folder is a library folder', async () => {
      await writePlugin('example', exampleManifest())
      await addLibraryFolder(pluginsPath)

      await expectNoPluginsLoaded(pluginsPath)
    })

    it('should not load plugins when a library folder is inside the plugins folder', async () => {
      await writePlugin('example', exampleManifest())
      const libraryFolderPath = Path.join(pluginsPath, 'books')
      await addLibraryFolder(libraryFolderPath)

      await expectNoPluginsLoaded(libraryFolderPath)
    })

    it('should compare real paths so a symlinked library folder is caught', async () => {
      await writePlugin('example', exampleManifest())
      const symlinkPath = `${pluginsPath}-link`
      await symlinkFolder(pluginsPath, symlinkPath)
      try {
        await addLibraryFolder(symlinkPath)
        await expectNoPluginsLoaded(symlinkPath)
      } finally {
        await fs.rm(symlinkPath, { force: true })
      }
    })

    it('should load plugins when library folders do not overlap the plugins folder', async () => {
      await writePlugin('example', exampleManifest())
      // Shares a name prefix with the plugins folder but is not inside it
      await addLibraryFolder(`${pluginsPath}-books`)

      await PluginManager.init({ pluginsPath, enabled: true })

      expect(PluginManager.loadError).to.be.null
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID)).to.not.be.null
    })

    it('should clear the load error when plugins are loaded again', async () => {
      await addLibraryFolder(pluginsPath)
      await PluginManager.init({ pluginsPath, enabled: true })
      expect(PluginManager.loadError).to.be.a('string')

      await PluginManager.init({ enabled: false })
      expect(PluginManager.loadError).to.be.null
    })
  })

  describe('with a loaded plugin', () => {
    /** @type {import('../../../server/managers/PluginManager').PluginEntry} */
    let plugin
    const adminUser = { username: 'admin', type: 'admin' }
    const user = { username: 'user', type: 'user' }

    beforeEach(async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: true })
      plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
    })

    it('getLoadedPlugin should match ids case-insensitively', () => {
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID.toUpperCase())).to.equal(plugin)
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID_2)).to.be.null
      expect(PluginManager.getLoadedPlugin(undefined)).to.be.null
    })

    it('getPluginsForUser should filter extensions by account type and leave out config', () => {
      const forUser = PluginManager.getPluginsForUser(user)
      expect(forUser).to.have.length(1)
      expect(forUser[0]).to.have.keys(['id', 'name', 'version', 'extensions'])
      expect(forUser[0].extensions.map((e) => e.name)).to.deep.equal(['report'])
      expect(forUser[0].extensions[0]).to.not.have.property('restrictToAccountTypes')

      const forAdmin = PluginManager.getPluginsForUser(adminUser)
      expect(forAdmin[0].extensions.map((e) => e.name)).to.deep.equal(['report', 'adminOnly'])
    })

    describe('runAction', () => {
      it('should validate prompt form data before calling the plugin', async () => {
        const extension = PluginManager.getExtension(plugin, 'report')
        const result = await PluginManager.runAction(plugin, extension, { user }, { reason: '' })

        expect(result.success).to.be.false
        expect(result.errors).to.deep.equal(['"Reason" is required'])
        expect(calls('example', 'onAction')).to.have.length(0)
      })

      it('should call onAction with the action context and validated data', async () => {
        global.__pluginTestBehavior = { example: { onAction: { message: 'Reported!' } } }
        const libraryItem = { id: 'li1' }
        const extension = PluginManager.getExtension(plugin, 'report')
        const result = await PluginManager.runAction(plugin, extension, { user, libraryItem }, { reason: 'Bad audio', extra: 'dropped' })

        expect(result).to.deep.equal({ success: true, message: 'Reported!' })
        const [context, actionName, target, data] = calls('example', 'onAction')[0].args
        expect(context.user).to.equal(user)
        expect(context.libraryItem).to.equal(libraryItem)
        expect(context.pluginInstance.id).to.equal(PLUGIN_ID)
        expect(actionName).to.equal('report')
        expect(target).to.equal('item.detail.actions')
        expect(data).to.deep.equal({ reason: 'Bad audio' })
      })

      it('should return the error returned by the plugin', async () => {
        global.__pluginTestBehavior = { example: { onAction: { error: 'Service unavailable' } } }
        const result = await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'adminOnly'), { user: adminUser }, {})
        expect(result).to.deep.equal({ success: false, message: 'Service unavailable' })
      })

      it('should catch errors thrown by the plugin', async () => {
        global.__pluginTestBehavior = { example: { onAction: 'throw' } }
        const result = await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'adminOnly'), { user: adminUser }, {})
        expect(result).to.deep.equal({ success: false, message: null, threw: true, timedOut: false })
      })
    })

    describe('saveConfig', () => {
      it('should reject invalid config without calling the plugin', async () => {
        const result = await PluginManager.saveConfig(plugin, { enable: 'yes' })
        expect(result.success).to.be.false
        expect(result.errors).to.have.length(1)
        expect(calls('example', 'onConfigSave')).to.have.length(0)
      })

      it('should call onConfigSave then save config, keeping keys that are not form fields', async () => {
        plugin.instance.config = { enable: true, internal: 'keep me' }
        await plugin.instance.save()

        const result = await PluginManager.saveConfig(plugin, { requestAddress: 'https://example.com', enable: false })
        expect(result).to.deep.equal({ success: true, message: null })

        const [, config] = calls('example', 'onConfigSave')[0].args
        expect(config).to.deep.equal({ requestAddress: 'https://example.com', enable: false })

        const record = await Database.pluginModel.findByPk(PLUGIN_ID)
        expect(record.config).to.deep.equal({ enable: false, internal: 'keep me', requestAddress: 'https://example.com' })
      })

      it('should not save config the plugin rejects', async () => {
        global.__pluginTestBehavior = { example: { onConfigSave: { error: 'Invalid address' } } }
        const result = await PluginManager.saveConfig(plugin, { requestAddress: 'nope', enable: true })
        expect(result).to.deep.equal({ success: false, message: 'Invalid address' })

        const record = await Database.pluginModel.findByPk(PLUGIN_ID)
        expect(record.config).to.deep.equal({ enable: true })
      })

      it('should not save config when onConfigSave throws', async () => {
        global.__pluginTestBehavior = { example: { onConfigSave: 'throw' } }
        const result = await PluginManager.saveConfig(plugin, { requestAddress: 'x', enable: true })
        expect(result.threw).to.be.true

        const record = await Database.pluginModel.findByPk(PLUGIN_ID)
        expect(record.config).to.deep.equal({ enable: true })
      })
    })

    it('toJSONForAdmin should include config and status', () => {
      const json = PluginManager.toJSONForAdmin(plugin)
      expect(json.id).to.equal(PLUGIN_ID)
      expect(json.status).to.equal('running')
      expect(json.isLoaded).to.be.true
      expect(json.isEnabled).to.be.true
      expect(json.wasApproved).to.be.true
      expect(json.hash).to.equal(plugin.hash)
      expect(json.apiVersion).to.equal(0)
      expect(json.error).to.be.null
      expect(json.config).to.deep.equal({ enable: true })
      expect(json.secretsSet).to.deep.equal([])
      expect(json.manifest.extensions).to.have.length(2)
    })

    it('onAction should fail when it does not finish in time', async () => {
      PluginManager.hookTimeoutMs = 50
      global.__pluginTestBehavior = { example: { onAction: 'hang' } }
      const result = await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'adminOnly'), { user: adminUser }, {})
      expect(result).to.deep.equal({ success: false, message: null, threw: true, timedOut: true })
    })
  })

  describe('approval', () => {
    it('should not run a new plugin until the root user approves it', async () => {
      await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false })
      await PluginManager.init({ pluginsPath, enabled: true })

      const plugin = PluginManager.getPlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('awaitingApproval')
      expect(plugin.hash).to.equal(await hashPluginFolder(plugin.path))
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID)).to.be.null
      expect(calls('example')).to.have.length(0)
      expect(await Database.pluginModel.count()).to.equal(0)
      expect(PluginManager.toJSONForAdmin(plugin).wasApproved).to.be.false
    })

    it('should start the plugin when approved with the hash of its files', async () => {
      await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false })
      await PluginManager.init({ pluginsPath, enabled: true })
      const { hash } = PluginManager.getPlugin(PLUGIN_ID)

      let error = await PluginManager.enablePlugin(PLUGIN_ID).catch((e) => e)
      expect(error.status).to.equal(409)
      error = await PluginManager.enablePlugin(PLUGIN_ID, { hash: 'f'.repeat(64) }).catch((e) => e)
      expect(error.status).to.equal(409)
      expect(calls('example')).to.have.length(0)

      const plugin = await PluginManager.enablePlugin(PLUGIN_ID, { hash })
      expect(plugin.status).to.equal('running')
      expect(calls('example', 'init')).to.have.length(1)
      const record = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(record.approvedHash).to.equal(hash)
      expect(record.isEnabled).to.be.true
      expect(record.config).to.deep.equal({ enable: true })
    })

    it('should refuse to approve files that changed after the page loaded', async () => {
      await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false })
      await PluginManager.init({ pluginsPath, enabled: true })
      const { hash } = PluginManager.getPlugin(PLUGIN_ID)
      await fs.writeFile(Path.join(pluginsPath, 'example', 'index.js'), `${TEST_PLUGIN_INDEX}\n// changed`)

      const error = await PluginManager.enablePlugin(PLUGIN_ID, { hash }).catch((e) => e)
      expect(error.status).to.equal(409)
      expect(calls('example')).to.have.length(0)
    })

    it('should need a new approval when the plugin files change', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: true })
      expect(PluginManager.getLoadedPlugin(PLUGIN_ID)).to.not.be.null

      await fs.writeFile(Path.join(pluginsPath, 'example', 'extra.js'), 'module.exports = 1')
      await PluginManager.init({ pluginsPath, enabled: true })

      const plugin = PluginManager.getPlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('awaitingApproval')
      expect(PluginManager.toJSONForAdmin(plugin).wasApproved).to.be.true
      expect(calls('example', 'init')).to.have.length(1)
    })

    it('should not start an approved plugin that was disabled, and enable it without a hash', async () => {
      await writePlugin('example', exampleManifest())
      await approveInDb(PLUGIN_ID, await hashPluginFolder(Path.join(pluginsPath, 'example')), { isEnabled: false })
      await PluginManager.init({ pluginsPath, enabled: true })
      expect(PluginManager.getPlugin(PLUGIN_ID).status).to.equal('disabled')
      expect(calls('example')).to.have.length(0)

      const plugin = await PluginManager.enablePlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('running')
    })
  })

  describe('hashPluginFolder', () => {
    it('should change when a file is added, changed or renamed, and skip .git folders', async () => {
      const dir = await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false })
      const hash = await hashPluginFolder(dir)
      expect(hash).to.match(/^[0-9a-f]{64}$/)
      expect(await hashPluginFolder(dir)).to.equal(hash)

      await fs.mkdir(Path.join(dir, '.git'))
      await fs.writeFile(Path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main')
      expect(await hashPluginFolder(dir)).to.equal(hash)

      await fs.writeFile(Path.join(dir, 'a.js'), '1')
      const withFile = await hashPluginFolder(dir)
      expect(withFile).to.not.equal(hash)
      await fs.writeFile(Path.join(dir, 'a.js'), '2')
      const changed = await hashPluginFolder(dir)
      expect(changed).to.not.equal(withFile)
      await fs.rename(Path.join(dir, 'a.js'), Path.join(dir, 'b.js'))
      expect(await hashPluginFolder(dir)).to.not.equal(changed)
    })

    it('should follow symlinks and refuse symlink loops and too many files', async () => {
      const dir = await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false })
      const outside = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugins-outside-'))
      try {
        await fs.writeFile(Path.join(outside, 'lib.js'), 'one')
        await symlinkFolder(outside, Path.join(dir, 'lib'))
        const hash = await hashPluginFolder(dir)
        await fs.writeFile(Path.join(outside, 'lib.js'), 'two')
        expect(await hashPluginFolder(dir)).to.not.equal(hash)

        await symlinkFolder(dir, Path.join(outside, 'loop'))
        let error = await hashPluginFolder(dir).catch((e) => e)
        expect(error.message).to.match(/Symlink loop/)
        await fs.rm(Path.join(outside, 'loop'))

        error = await hashPluginFolder(dir, { maxFiles: 2 }).catch((e) => e)
        expect(error.message).to.match(/more than 2 files/)
      } finally {
        await fs.rm(outside, { recursive: true, force: true })
      }
    })
  })

  describe('lifecycle', () => {
    it('disablePlugin should call shutdown, stop event handlers and keep the plugin stopped after a restart', async () => {
      await writePlugin('example', exampleManifest({ apiVersion: 1 }))
      await PluginManager.init({ pluginsPath, enabled: true })

      const plugin = await PluginManager.disablePlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('disabled')
      expect(calls('example', 'shutdown')).to.have.length(1)
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).isEnabled).to.be.false

      ServerEvents.emit('libraryItem.added', () => ({ libraryItem: { id: 'li1' } }))
      await flushEvents()
      expect(calls('example', 'libraryItem.added')).to.have.length(0)

      await PluginManager.init({ pluginsPath, enabled: true })
      expect(PluginManager.getPlugin(PLUGIN_ID).status).to.equal('disabled')
      expect(calls('example', 'init')).to.have.length(1)
    })

    it('should keep stopping a plugin whose shutdown throws or hangs', async () => {
      global.__pluginTestBehavior = { example: { shutdown: 'hang' }, other: { shutdown: 'throw' } }
      await writePlugin('example', exampleManifest())
      await writePlugin('other', exampleManifest({ id: PLUGIN_ID_2, name: 'other' }))
      await PluginManager.init({ pluginsPath, enabled: true, shutdownTimeoutMs: 50 })

      await PluginManager.shutdown()
      expect(PluginManager.loadedPlugins).to.have.length(0)
      expect(calls('example', 'shutdown')).to.have.length(1)
      expect(calls('other', 'shutdown')).to.have.length(1)
    })

    it('should not keep the code of a stopped plugin in memory', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: true })
      const countModules = () =>
        Object.values(require.cache)
          .flatMap((cachedModule) => cachedModule.children)
          .filter((child) => child.filename?.startsWith(pluginsPath)).length
      const running = countModules()
      expect(running).to.be.above(0)
      for (let i = 0; i < 3; i++) await PluginManager.reloadPlugin(PLUGIN_ID)
      expect(countModules()).to.equal(running)
      await PluginManager.disablePlugin(PLUGIN_ID)
      expect(countModules()).to.equal(0)
    })

    it('reloadPlugin should load changed code once it is approved again', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: true })

      await fs.writeFile(Path.join(pluginsPath, 'example', 'index.js'), `${TEST_PLUGIN_INDEX}\nmodule.exports.init = async () => { global.__pluginTestCalls.newCode = true }`)
      let plugin = await PluginManager.reloadPlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('awaitingApproval')
      expect(calls('example', 'shutdown')).to.have.length(1)
      expect(global.__pluginTestCalls.newCode).to.be.undefined

      plugin = await PluginManager.enablePlugin(PLUGIN_ID, { hash: plugin.hash })
      expect(plugin.status).to.equal('running')
      expect(global.__pluginTestCalls.newCode).to.be.true
    })

    it('uninstallPlugin should delete the folder and keep the settings unless asked', async () => {
      await writePlugin('example', exampleManifest())
      await writePlugin('other', exampleManifest({ id: PLUGIN_ID_2, name: 'other' }))
      await PluginManager.init({ pluginsPath, enabled: true })

      await PluginManager.uninstallPlugin(PLUGIN_ID)
      expect(calls('example', 'shutdown')).to.have.length(1)
      expect(PluginManager.getPlugin(PLUGIN_ID)).to.be.null
      await fs.access(Path.join(pluginsPath, 'example')).then(
        () => expect.fail('folder still exists'),
        () => {}
      )
      const record = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(record.config).to.deep.equal({ enable: true })
      expect(record.isEnabled).to.be.false
      expect(record.approvedHash).to.be.null

      await PluginManager.uninstallPlugin(PLUGIN_ID_2, { deleteData: true })
      expect(await Database.pluginModel.findByPk(PLUGIN_ID_2)).to.be.null
    })

    it('uninstallPlugin should remove a symlinked plugin folder without deleting what it links to', async () => {
      const outside = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugins-outside-'))
      try {
        await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: outside })
        await symlinkFolder(Path.join(outside, 'example'), Path.join(pluginsPath, 'example'))
        await approveInDb(PLUGIN_ID, await hashPluginFolder(Path.join(pluginsPath, 'example')))
        await PluginManager.init({ pluginsPath, enabled: true })
        expect(PluginManager.getLoadedPlugin(PLUGIN_ID)).to.not.be.null

        await PluginManager.uninstallPlugin(PLUGIN_ID)
        expect(await fs.readdir(pluginsPath)).to.deep.equal([])
        expect(await fs.readdir(Path.join(outside, 'example'))).to.have.members(['index.js', 'manifest.json'])
      } finally {
        await fs.rm(outside, { recursive: true, force: true })
      }
    })

    it('reloadAll should find new and removed plugin folders', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: true })

      await writePlugin('other', exampleManifest({ id: PLUGIN_ID_2, name: 'other' }), TEST_PLUGIN_INDEX, { approve: false })
      await fs.rm(Path.join(pluginsPath, 'example'), { recursive: true })
      await PluginManager.reloadAll()

      expect(PluginManager.plugins.map((p) => [p.dirname, p.status])).to.deep.equal([['other', 'awaitingApproval']])
      expect(calls('example', 'shutdown')).to.have.length(1)
    })

    it('should run plugin operations one at a time', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.init({ pluginsPath, enabled: true })

      const results = await Promise.all([PluginManager.disablePlugin(PLUGIN_ID), PluginManager.enablePlugin(PLUGIN_ID), PluginManager.disablePlugin(PLUGIN_ID)])
      expect(results.map((p) => p.status)).to.deep.equal(['disabled', 'running', 'disabled'])
      expect(calls('example', 'init')).to.have.length(2)
      expect(calls('example', 'shutdown')).to.have.length(2)
    })

    it('should remove folders left by an install that did not finish', async () => {
      await fs.mkdir(Path.join(pluginsPath, '.install-123'))
      await fs.writeFile(Path.join(pluginsPath, '.download-123'), 'zip')
      await PluginManager.init({ pluginsPath, enabled: true })
      expect(await fs.readdir(pluginsPath)).to.deep.equal([])
    })
  })

  describe('development plugins folder', () => {
    let devPluginsPath

    beforeEach(async () => {
      devPluginsPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-dev-plugins-test-'))
    })

    afterEach(async () => {
      await fs.rm(devPluginsPath, { recursive: true, force: true })
    })

    it('should run plugins without approval, and keep them stopped once disabled', async () => {
      await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: devPluginsPath })
      await PluginManager.init({ pluginsPath, devPluginsPath, enabled: true })

      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
      expect(plugin.isDev).to.be.true
      expect(plugin.hash).to.be.null
      expect(calls('example', 'init')).to.have.length(1)

      const error = await PluginManager.uninstallPlugin(PLUGIN_ID).catch((e) => e)
      expect(error.status).to.equal(400)

      await PluginManager.disablePlugin(PLUGIN_ID)
      await PluginManager.init({ pluginsPath, devPluginsPath, enabled: true })
      expect(PluginManager.getPlugin(PLUGIN_ID).status).to.equal('disabled')
    })

    it('should not load plugins when the development folder overlaps a library folder', async () => {
      await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: devPluginsPath })
      const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
      await Database.libraryFolderModel.create({ path: devPluginsPath, libraryId: library.id })
      await PluginManager.init({ pluginsPath, devPluginsPath, enabled: true })

      expect(PluginManager.plugins).to.deep.equal([])
      expect(PluginManager.loadError).to.include(devPluginsPath)
    })
  })

  describe('plugin API v1', () => {
    const v1Manifest = (overrides = {}) => exampleManifest({ apiVersion: 1, ...overrides })
    const getContext = (name = 'example') => calls(name, 'init')[0].args[0]

    it('should give the stable API instead of server internals', async () => {
      await writePlugin('example', v1Manifest())
      await PluginManager.init({ pluginsPath, enabled: true })

      const context = getContext()
      expect(context.apiVersion).to.equal(1)
      expect(context.plugin).to.deep.equal({ id: PLUGIN_ID, name: 'example', version: '1.0.0', path: Path.join(pluginsPath, 'example'), isDev: false })
      expect(context.Database).to.be.undefined
      expect(context.pluginInstance).to.be.undefined
      expect(context.internals.Database).to.equal(Database)
      expect(context.getConfig()).to.deep.equal({ enable: true })
      expect(context.events.names).to.include('mediaProgress.finished')
    })

    it('should pass plain JSON user and library item to onAction', async () => {
      await writePlugin('example', v1Manifest())
      await PluginManager.init({ pluginsPath, enabled: true })
      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)

      const user = { id: 'u1', username: 'user', type: 'user', pash: 'secret' }
      const libraryItem = { id: 'li1', toOldJSONExpanded: () => ({ id: 'li1', media: {} }) }
      await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'report'), { user, libraryItem }, { reason: 'x' })

      const [context] = calls('example', 'onAction')[0].args
      expect(context.user).to.deep.equal({ id: 'u1', username: 'user', type: 'user' })
      expect(context.libraryItem).to.deep.equal({ id: 'li1', media: {} })
    })

    describe('events', () => {
      it('should deliver server events after they happen, with a copy of the payload for each plugin', async () => {
        await writePlugin('example', v1Manifest())
        await writePlugin('other', v1Manifest({ id: PLUGIN_ID_2, name: 'other' }))
        await PluginManager.init({ pluginsPath, enabled: true })

        const payload = { libraryItem: { id: 'li1', title: 'Original' } }
        ServerEvents.emit('libraryItem.added', () => payload)
        expect(calls('example', 'libraryItem.added')).to.have.length(0)
        await flushEvents()

        const [examplePayload] = calls('example', 'libraryItem.added')[0].args
        const [otherPayload] = calls('other', 'libraryItem.added')[0].args
        expect(examplePayload.libraryItem.title).to.equal('changed by example')
        expect(otherPayload.libraryItem.title).to.equal('changed by other')
        expect(payload.libraryItem.title).to.equal('Original')
      })

      it('should catch errors in handlers', async () => {
        global.__pluginTestBehavior = { example: { handler: 'throw' } }
        await writePlugin('example', v1Manifest())
        await PluginManager.init({ pluginsPath, enabled: true })

        ServerEvents.emit('libraryItem.added', () => ({ libraryItem: { id: 'li1' } }))
        await flushEvents()
        expect(calls('example', 'libraryItem.added')).to.have.length(1)
        expect(Logger.error.calledWithMatch(sinon.match(/handler for "libraryItem.added" failed/))).to.be.true
        expect(PluginManager.getLoadedPlugin(PLUGIN_ID)).to.not.be.null
      })

      it('should fail init when the plugin subscribes to an unknown event', async () => {
        global.__pluginTestBehavior = { example: { init: 'subscribeUnknown' } }
        await writePlugin('example', v1Manifest())
        await PluginManager.init({ pluginsPath, enabled: true })

        expect(PluginManager.getPlugin(PLUGIN_ID).error).to.match(/Unknown server event "no.such.event"/)
      })

      it('should not build payloads when no plugin is subscribed', () => {
        const getPayload = sinon.spy()
        ServerEvents.emit('libraryItem.added', getPayload)
        expect(getPayload.called).to.be.false
      })
    })

    describe('storage', () => {
      beforeEach(async () => {
        await writePlugin('example', v1Manifest())
        await PluginManager.init({ pluginsPath, enabled: true })
      })

      it('should save values in the plugin record', async () => {
        const { storage } = getContext()
        await Promise.all([storage.set('a', { list: [1, 2] }), storage.set('b', 'text'), storage.set('c', 3)])
        expect(storage.get('a')).to.deep.equal({ list: [1, 2] })
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).extraData).to.deep.equal({ a: { list: [1, 2] }, b: 'text', c: 3 })

        storage.get('a').list.push(3)
        expect(storage.get('a')).to.deep.equal({ list: [1, 2] })

        await storage.delete('b')
        await storage.set('c', undefined)
        expect(storage.getAll()).to.deep.equal({ a: { list: [1, 2] } })
        expect(storage.get('missing')).to.be.undefined
      })

      it('should update a value from the stored one, with no other write in between', async () => {
        const { storage } = getContext()
        await Promise.all([1, 2, 3].map((item) => storage.update('list', (list = []) => [...list, item])))
        expect(storage.get('list')).to.deep.equal([1, 2, 3])

        expect(await storage.update('list', async () => []).catch((e) => e.message)).to.match(/cannot be async/)
        expect(await storage.update('list', 'text').catch((e) => e.message)).to.match(/needs a function/)
        expect(storage.get('list')).to.deep.equal([1, 2, 3])
        await storage.update('list', () => undefined)
        expect(storage.getAll()).to.deep.equal({})
      })

      it('should not let code of a stopped version replace what the new version stored', async () => {
        const { storage, events } = getContext()
        // Not awaited: saved before the plugin starts again
        storage.set('version', 'one')
        await PluginManager.reloadPlugin(PLUGIN_ID)
        const current = calls('example', 'init')[1].args[0]
        expect(current.storage.get('version')).to.equal('one')
        await current.storage.set('version', 'two')

        // As in a timer that was not cleared, where an error would stop the server
        await storage.set('version', 'old')
        await storage.delete('version')
        events.on('libraryItem.added', () => {})
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).extraData).to.deep.equal({ version: 'two' })
        expect(Logger.warn.args.filter(([message]) => /still ran code after it was stopped/.test(message))).to.have.length(1)
      })

      it('should refuse values that are not JSON, bad keys and too much data', async () => {
        const { storage } = getContext()
        expect(await storage.set('fn', () => {}).catch((e) => e.message)).to.match(/must be JSON/)
        expect(() => storage.get('')).to.throw(/storage key/)
        expect(await storage.set('big', 'x'.repeat(STORAGE_MAX_LENGTH)).catch((e) => e.message)).to.match(/cannot be bigger/)
        expect(storage.getAll()).to.deep.equal({})
      })
    })
  })

  describe('password fields', () => {
    const secretManifest = exampleManifest({
      config: {
        formFields: [
          { name: 'address', type: 'text', label: 'Address' },
          { name: 'apiKey', type: 'password', label: 'API key', required: true }
        ]
      }
    })

    it('should never return saved passwords, keep them when left empty and clear them with null', async () => {
      await writePlugin('example', secretManifest)
      await PluginManager.init({ pluginsPath, enabled: true })
      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)

      expect((await PluginManager.saveConfig(plugin, { address: 'a' })).errors).to.deep.equal(['"API key" is required'])
      expect((await PluginManager.saveConfig(plugin, { address: 'a', apiKey: 'secret' })).success).to.be.true
      let json = PluginManager.toJSONForAdmin(plugin)
      expect(json.config).to.deep.equal({ address: 'a' })
      expect(json.secretsSet).to.deep.equal(['apiKey'])

      expect((await PluginManager.saveConfig(plugin, { address: 'b', apiKey: '' })).success).to.be.true
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).config).to.deep.equal({ address: 'b', apiKey: 'secret' })
      const [, configSeenByPlugin] = calls('example', 'onConfigSave')[1].args
      expect(configSeenByPlugin.apiKey).to.equal('secret')

      expect((await PluginManager.saveConfig(plugin, { address: 'b', apiKey: null })).errors).to.deep.equal(['"API key" is required'])
      expect((await PluginManager.saveConfig(plugin, { address: 'c', apiKey: 'new' })).success).to.be.true
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).config.apiKey).to.equal('new')
      json = PluginManager.toJSONForAdmin(plugin)
      expect(JSON.stringify(json)).to.not.include('new"')
    })

    it('should save settings of a stopped plugin without calling it', async () => {
      await writePlugin('example', secretManifest)
      await approveInDb(PLUGIN_ID, await hashPluginFolder(Path.join(pluginsPath, 'example')), { isEnabled: false })
      await PluginManager.init({ pluginsPath, enabled: true })
      const plugin = PluginManager.getPlugin(PLUGIN_ID)

      expect((await PluginManager.saveConfig(plugin, { address: 'a', apiKey: 'secret' })).success).to.be.true
      expect(calls('example')).to.have.length(0)
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).config).to.deep.equal({ address: 'a', apiKey: 'secret' })
    })
  })

  describe('installPluginFromFolder', () => {
    async function writeInstallFolder(manifest, indexJs = TEST_PLUGIN_INDEX) {
      const folder = await PluginManager.createTempFolder()
      await fs.writeFile(Path.join(folder, 'manifest.json'), JSON.stringify(manifest))
      await fs.writeFile(Path.join(folder, 'index.js'), indexJs)
      return folder
    }
    const source = { type: 'repository', repositoryId: 'repo1', repositoryUrl: 'https://example.com/index.json', repositoryName: 'Example', version: '1.0.0', downloadUrl: 'https://example.com/a.zip', sha256: 'a'.repeat(64), installedAt: 1 }

    beforeEach(async () => {
      await PluginManager.init({ pluginsPath, enabled: true })
    })

    it('should install, approve and start a new plugin', async () => {
      const folder = await writeInstallFolder(exampleManifest())
      const { plugin, message } = await PluginManager.installPluginFromFolder(folder, { source })

      expect(message).to.be.null
      expect(plugin.status).to.equal('running')
      expect(plugin.path).to.equal(Path.join(pluginsPath, PLUGIN_ID))
      expect(await fs.readdir(pluginsPath)).to.deep.equal([PLUGIN_ID])
      const record = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(record.approvedHash).to.equal(await hashPluginFolder(plugin.path))
      expect(record.isEnabled).to.be.true
      expect(record.source).to.deep.equal(source)
    })

    it('should update a plugin in its folder, stopping the old version first', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.reloadAll()

      const folder = await writeInstallFolder(exampleManifest({ version: '2.0.0' }))
      const { plugin } = await PluginManager.installPluginFromFolder(folder, { source: { ...source, version: '2.0.0' } })

      expect(plugin.status).to.equal('running')
      expect(plugin.path).to.equal(Path.join(pluginsPath, 'example'))
      expect(plugin.manifest.version).to.equal('2.0.0')
      expect(calls('example', 'shutdown')).to.have.length(1)
      expect(calls('example', 'init')).to.have.length(2)
      expect(await fs.readdir(pluginsPath)).to.deep.equal(['example'])
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).version).to.equal('2.0.0')
    })

    it('should put the installed version back when the new version fails to start', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.reloadAll()
      const before = await Database.pluginModel.findByPk(PLUGIN_ID)

      const folder = await writeInstallFolder(exampleManifest({ version: '2.0.0' }), 'module.exports.init = () => { throw new Error("broken release") }\nmodule.exports.onAction = () => {}')
      const error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
      expect(error.status).to.equal(400)
      expect(error.message).to.match(/failed to start, so the installed version was put back.*broken release/)

      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
      expect(plugin.manifest.version).to.equal('1.0.0')
      expect(calls('example', 'init')).to.have.length(2)
      expect(await fs.readdir(pluginsPath)).to.deep.equal(['example'])
      const after = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(after.version).to.equal('1.0.0')
      expect(after.approvedHash).to.equal(before.approvedHash)
      expect(after.source).to.be.null
    })

    it('should keep a disabled plugin stopped when it is updated', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.reloadAll()
      await PluginManager.disablePlugin(PLUGIN_ID)

      const { plugin, message } = await PluginManager.installPluginFromFolder(await writeInstallFolder(exampleManifest({ version: '2.0.0' })), { source })
      expect(plugin.status).to.equal('disabled')
      expect(plugin.manifest.version).to.equal('2.0.0')
      expect(message).to.match(/still disabled/)
      expect(calls('example', 'init')).to.have.length(1)

      // The new version is approved
      expect((await PluginManager.enablePlugin(PLUGIN_ID)).status).to.equal('running')
    })

    // fs.move copies the folder and then deletes it when Windows refuses the rename. With a file open, that leaves
    // only a part of the installed version, so there it must only be renamed.
    for (const [platform, method, message] of [
      ['linux', 'move', 'EBUSY: resource busy or locked'],
      ['win32', 'rename', 'EPERM: operation not permitted']
    ]) {
      it(`should keep the installed version when its folder cannot be moved, on ${platform}`, async () => {
        await writePlugin('example', exampleManifest())
        await PluginManager.reloadAll()
        const folder = await writeInstallFolder(exampleManifest({ version: '2.0.0' }))
        const filesBefore = (await fs.readdir(Path.join(pluginsPath, 'example'))).sort()
        const original = fsExtra[method]
        sinon.stub(fsExtra, method).callsFake((from, to) => (from === Path.join(pluginsPath, 'example') ? Promise.reject(Object.assign(new Error(message), { code: message.split(':')[0] })) : original(from, to)))
        sinon.stub(process, 'platform').value(platform)

        const error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
        expect(error.status).to.equal(500)
        expect(error.message).to.include(`so it was kept: ${message}`)
        const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
        expect(plugin.manifest.version).to.equal('1.0.0')
        expect(plugin.status).to.equal('running')
        expect((await fs.readdir(Path.join(pluginsPath, 'example'))).sort()).to.deep.equal(filesBefore)
        expect((await fs.readdir(pluginsPath)).filter((name) => name.startsWith('.backup-'))).to.deep.equal([])
      })
    }

    it('should say where the installed version is when it cannot be put back', async () => {
      await writePlugin('example', exampleManifest())
      await PluginManager.reloadAll()
      const folder = await writeInstallFolder(exampleManifest({ version: '2.0.0' }))
      const move = fsExtra.move
      sinon.stub(fsExtra, 'move').callsFake((from, to) => (to === Path.join(pluginsPath, 'example') ? Promise.reject(new Error('EBUSY: resource busy or locked')) : move(from, to)))

      const error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
      expect(error.message).to.match(/Failed to move the plugin into the plugins folder/)
      // Shown on the Plugins page, not gone from it
      expect(PluginManager.plugins.map((plugin) => [plugin.dirname, plugin.status])).to.deep.equal([['example', 'failed']])
      const [backupName] = (await fs.readdir(pluginsPath)).filter((name) => name.startsWith('.backup-'))
      expect(Logger.error.args.some(([message]) => message.includes(backupName) && message.includes('move them to'))).to.be.true
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).version).to.equal('1.0.0')
    })

    it('should keep a new plugin that fails to start and say why', async () => {
      const folder = await writeInstallFolder(exampleManifest(), 'module.exports.init = () => { throw new Error("needs setup") }\nmodule.exports.onAction = () => {}')
      const { plugin, message } = await PluginManager.installPluginFromFolder(folder, { source })
      expect(plugin.status).to.equal('failed')
      expect(message).to.match(/needs setup/)
      expect(PluginManager.getPlugin(PLUGIN_ID)).to.equal(plugin)
    })

    it('should refuse invalid plugins, symlinked plugin folders and plugins checkExisting refuses', async () => {
      let folder = await writeInstallFolder({ id: PLUGIN_ID })
      expect((await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)).status).to.equal(400)

      const outside = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugins-outside-'))
      try {
        await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: outside })
        await symlinkFolder(Path.join(outside, 'example'), Path.join(pluginsPath, 'example'))
        await PluginManager.reloadAll()
        folder = await writeInstallFolder(exampleManifest({ version: '2.0.0' }))
        const error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
        expect(error.message).to.match(/is a symlink/)
      } finally {
        await fs.rm(outside, { recursive: true, force: true })
      }

      const checkExisting = () => {
        throw new PluginManager.PluginError(409, 'installed from elsewhere')
      }
      const error = await PluginManager.installPluginFromFolder(folder, { source, checkExisting }).catch((e) => e)
      expect(error.message).to.equal('installed from elsewhere')
    })
  })

  describe('docs example plugin', () => {
    // Tests run from the repository root
    const examplePath = Path.resolve(process.cwd(), 'docs/plugins/example-plugin')
    const exampleId = require(Path.join(examplePath, 'manifest.json')).id
    let server = null
    let webhookUrl = null
    let webhookBodies = []
    let webhookAuthorizations = []

    beforeEach(async () => {
      webhookBodies = []
      webhookAuthorizations = []
      server = http.createServer((req, res) => {
        webhookAuthorizations.push(req.headers.authorization || null)
        let body = ''
        req.on('data', (chunk) => (body += chunk))
        req.on('end', () => {
          webhookBodies.push(JSON.parse(body))
          res.end('ok')
        })
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      webhookUrl = `http://127.0.0.1:${server.address().port}/hook`

      const dir = Path.join(pluginsPath, 'example-plugin')
      await fs.cp(examplePath, dir, { recursive: true })
      await approveInDb(exampleId, await hashPluginFolder(dir))
      await PluginManager.init({ pluginsPath, enabled: true })
    })

    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve))
    })

    const waitForWebhooks = async (count) => {
      for (let i = 0; i < 100 && webhookBodies.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    }

    it('should start with the plugin API v1', () => {
      const plugin = PluginManager.getLoadedPlugin(exampleId)
      expect(plugin.status).to.equal('running')
      expect(plugin.manifest.apiVersion).to.equal(1)
      expect(plugin.subscriptions).to.have.length(1)
    })

    it('should store reports in plugin storage and send them to the webhook', async () => {
      const plugin = PluginManager.getLoadedPlugin(exampleId)
      const saved = await PluginManager.saveConfig(plugin, { webhookUrl, webhookToken: 't0ken', notifyOnFinished: false })
      expect(saved.success).to.be.true

      const user = { id: 'u1', username: 'reader', type: 'user' }
      const libraryItem = { id: 'li1', toOldJSONExpanded: () => ({ id: 'li1', media: { metadata: { title: 'A Book' } } }) }
      const report = await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'reportItem'), { user, libraryItem }, { issue: 'audio', details: 'Crackling' })
      expect(report).to.deep.equal({ success: true, message: 'Thanks, your report was sent' })
      expect(webhookBodies).to.have.length(1)
      expect(webhookBodies[0]).to.include({ event: 'report', libraryItemId: 'li1', title: 'A Book', username: 'reader', issue: 'audio', details: 'Crackling' })
      expect(webhookAuthorizations).to.deep.equal(['Bearer t0ken'])
      expect(plugin.instance.extraData.reports).to.have.length(1)

      const count = await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'showReportCount'), { user: { ...user, type: 'admin' }, libraryItem }, {})
      expect(count.message).to.equal('1 report(s). Latest from reader: audio')
    })

    it('should reject a webhook URL that is not http(s)', async () => {
      const plugin = PluginManager.getLoadedPlugin(exampleId)
      const result = await PluginManager.saveConfig(plugin, { webhookUrl: 'ftp://example.com', notifyOnFinished: false })
      expect(result.success).to.be.false
      expect(result.message).to.equal('Webhook URL must be an http(s) URL')
    })

    it('should send finished items to the webhook from the mediaProgress.finished event', async () => {
      const plugin = PluginManager.getLoadedPlugin(exampleId)
      await PluginManager.saveConfig(plugin, { webhookUrl, notifyOnFinished: true })
      sinon.stub(Database.userModel, 'getUserById').resolves({ id: 'u1', username: 'reader', type: 'user', isActive: true })
      sinon.stub(Database.libraryItemModel, 'getExpandedById').resolves({ toOldJSONExpanded: () => ({ id: 'li1', media: { metadata: { title: 'A Book' } } }) })

      ServerEvents.emit('mediaProgress.finished', () => ({ mediaProgress: { userId: 'u1', libraryItemId: 'li1', episodeId: null, isFinished: true } }))
      await waitForWebhooks(1)
      expect(webhookBodies).to.deep.equal([{ event: 'finished', userId: 'u1', username: 'reader', libraryItemId: 'li1', episodeId: null, title: 'A Book' }])
      expect(webhookAuthorizations).to.deep.equal([null])
    })
  })
})
