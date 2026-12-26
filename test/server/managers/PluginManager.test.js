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
const SocketAuthority = require('../../../server/SocketAuthority')
const cron = require('../../../server/libs/nodeCron')
const PluginManager = require('../../../server/managers/PluginManager')
const PluginSigningManager = require('../../../server/managers/PluginSigningManager')
const { hashPluginFolder, hashPluginFolderWithContent, SIGNATURE_FILENAME } = require('../../../server/utils/pluginFiles')
const { signRelease, getKeyId } = require('../../../server/utils/pluginSignature')
const { STORAGE_MAX_LENGTH } = require('../../../server/utils/pluginApi')

// AbortSignal is a Node global that the lint config does not list
const AbortSignalClass = new AbortController().signal.constructor

const PLUGIN_ID = 'e6205690-916c-4add-9a2b-2548266996ef'
const PLUGIN_ID_2 = '0f5c2a4e-3b1d-4c55-9a77-6a0d8f1c2b3e'
const randomPluginId = () => crypto.randomUUID()
/** Normalized permissions of a plugin with full access, which runs inside the server */
const FULL_ACCESS = { network: [], events: [], libraryItems: false, users: false, fullAccess: true, htmlPages: false }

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
      expect(forUser[0]).to.have.keys(['id', 'name', 'version', 'strings', 'hasUserConfig', 'extensions', 'pages'])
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
      await writePlugin('example', exampleManifest({ apiVersion: 1, permissions: { fullAccess: true } }))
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

    describe('reloading when files change', function () {
      // File events can take seconds on Windows while the computer is busy
      this.timeout(30000)

      /** Wait until check() returns true */
      async function waitFor(check, timeoutMs = 10000) {
        const start = Date.now()
        while (!check()) {
          if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for development plugins to reload')
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
      const devInit = () => PluginManager.init({ pluginsPath, devPluginsPath, enabled: true, devReloadDelayMs: 50 })
      const devEntry = (dirname = 'example') => PluginManager.plugins.find((p) => p.isDev && p.dirname === dirname)
      const changeIndex = (basePath = devPluginsPath) => fs.writeFile(Path.join(basePath, 'example', 'index.js'), `${TEST_PLUGIN_INDEX}\n// changed\n`)

      it('should reload a development plugin when its files change, and tell clients', async () => {
        await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: devPluginsPath })
        await devInit()
        expect(PluginManager.devWatcher).to.not.be.null
        expect(calls('example', 'init')).to.have.length(1)
        const emitter = sinon.spy(SocketAuthority, 'emitter')

        await changeIndex()
        await waitFor(() => calls('example', 'init').length === 2 && devEntry()?.status === 'running' && emitter.calledWith('plugins_updated'))
        expect(calls('example', 'shutdown')).to.have.length(1)
        expect(Logger.info.calledWithMatch('Reloaded development plugin "example" after its files changed')).to.be.true
      })

      it('should start a plugin added to the development folder, and remove a plugin whose folder is removed', async () => {
        await devInit()
        expect(PluginManager.plugins).to.deep.equal([])

        await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: devPluginsPath })
        await waitFor(() => PluginManager.getPlugin(PLUGIN_ID)?.status === 'running')
        expect(PluginManager.getPlugin(PLUGIN_ID).isDev).to.be.true

        await fs.rm(Path.join(devPluginsPath, 'example'), { recursive: true, force: true })
        await waitFor(() => PluginManager.plugins.length === 0)
        expect(calls('example', 'shutdown')).to.have.length(1)
      })

      it('should not reload for changes to hidden files, node_modules or backup files', async () => {
        const pluginPath = await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: devPluginsPath })
        await fs.mkdir(Path.join(pluginPath, 'node_modules', 'lib'), { recursive: true })
        await devInit()

        await fs.writeFile(Path.join(pluginPath, 'node_modules', 'lib', 'index.js'), 'module.exports = 1')
        await fs.mkdir(Path.join(pluginPath, '.cache'))
        await fs.writeFile(Path.join(pluginPath, '.cache', 'state.json'), '{}')
        await fs.writeFile(Path.join(pluginPath, 'index.js~'), '')
        await new Promise((resolve) => setTimeout(resolve, 400))
        expect(calls('example', 'init')).to.have.length(1)

        // Files in other folders do reload it
        await fs.mkdir(Path.join(pluginPath, 'lib'))
        await fs.writeFile(Path.join(pluginPath, 'lib', 'util.js'), 'module.exports = 2')
        await waitFor(() => calls('example', 'init').length === 2 && devEntry()?.status === 'running')
      })

      it('should show a broken manifest after a change, and start the plugin once it is fixed', async () => {
        await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: devPluginsPath })
        await devInit()
        const manifestPath = Path.join(devPluginsPath, 'example', 'manifest.json')

        await fs.writeFile(manifestPath, '{ "id": ')
        await waitFor(() => devEntry()?.status === 'failed')
        expect(devEntry().error).to.include('manifest.json is not valid JSON')
        expect(calls('example', 'shutdown')).to.have.length(1)

        await fs.writeFile(manifestPath, JSON.stringify(exampleManifest()))
        await waitFor(() => devEntry()?.status === 'running')
        expect(calls('example', 'init')).to.have.length(2)
      })

      it('should keep a disabled development plugin stopped when its files change', async () => {
        await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: devPluginsPath })
        await devInit()
        await PluginManager.disablePlugin(PLUGIN_ID)
        const disabledEntry = devEntry()

        await changeIndex()
        await waitFor(() => devEntry() !== disabledEntry)
        expect(devEntry().status).to.equal('disabled')
        expect(calls('example', 'init')).to.have.length(1)
      })

      it('should reload a plugin whose folder is a symlink when files in the linked folder change', async () => {
        const sourcePath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-dev-plugin-source-'))
        try {
          const pluginPath = await writePlugin('example', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: sourcePath })
          await symlinkFolder(pluginPath, Path.join(devPluginsPath, 'example'))
          await devInit()
          expect(calls('example', 'init')).to.have.length(1)

          await changeIndex(sourcePath)
          await waitFor(() => calls('example', 'init').length === 2 && devEntry()?.status === 'running')
        } finally {
          await fs.rm(sourcePath, { recursive: true, force: true })
        }
      })

      it('should stop watching when plugins are turned off, and not watch when watchDevPlugins is false', async () => {
        await devInit()
        expect(PluginManager.devWatcher).to.not.be.null
        await PluginManager.init({ enabled: false })
        expect(PluginManager.devWatcher).to.be.null

        await PluginManager.init({ pluginsPath, devPluginsPath, enabled: true, watchDevPlugins: false })
        expect(PluginManager.devWatcher).to.be.null
      })
    })
  })

  describe('plugin logs', () => {
    // With full access the plugin runs inside the server. Without extensions it needs no onAction hook.
    const v1Manifest = (overrides = {}) => exampleManifest({ apiVersion: 1, permissions: { fullAccess: true }, extensions: [], ...overrides })

    it('should keep what a plugin logs and what the server logs about it', async () => {
      await writePlugin('example', v1Manifest(), "module.exports.init = (context) => { context.log.info('Hello', { count: 2 }); context.log.debug('Details') }")
      await PluginManager.init({ pluginsPath, enabled: true })

      expect(PluginManager.logs.get(PLUGIN_ID).map((entry) => [entry.source, entry.level, entry.message])).to.deep.equal([
        ['plugin', 'info', 'Hello { count: 2 }'],
        ['plugin', 'debug', 'Details'],
        ['server', 'info', 'Started plugin "example" v1.0.0']
      ])
      // The server log gets them too
      expect(Logger.info.calledWith('[Plugin:example]', 'Hello', { count: 2 })).to.be.true
      expect(Logger.info.calledWith('[PluginManager] Started plugin "example" v1.0.0')).to.be.true
    })

    it('should keep why a plugin failed, with the error', async () => {
      await writePlugin('example', v1Manifest(), "module.exports.init = () => { throw new Error('init exploded') }")
      await PluginManager.init({ pluginsPath, enabled: true })

      const [entry] = PluginManager.logs.get(PLUGIN_ID)
      expect(entry).to.include({ source: 'server', level: 'error' })
      expect(entry.message).to.include('Plugin "example" init failed').and.to.include('init exploded')
    })

    it('should send new lines to the admins who listen to the plugin', async () => {
      const emit = sinon.stub(SocketAuthority, 'pluginLogEmitter')
      await writePlugin('example', v1Manifest(), "module.exports.init = (context) => context.log.warn('Careful')")
      await PluginManager.init({ pluginsPath, enabled: true })
      expect(emit.calledWithMatch(PLUGIN_ID, { level: 'warn', message: 'Careful', source: 'plugin' })).to.be.true
    })

    it('should keep the lines when a plugin is reloaded, and clear them when plugins load again from the start', async () => {
      await writePlugin('example', v1Manifest(), "module.exports.init = (context) => context.log.info('Hello')")
      await PluginManager.init({ pluginsPath, enabled: true })
      await PluginManager.reloadPlugin(PLUGIN_ID)
      expect(PluginManager.logs.get(PLUGIN_ID).map((entry) => entry.message)).to.deep.equal(['Hello', 'Started plugin "example" v1.0.0', 'Stopped plugin "example"', 'Hello', 'Started plugin "example" v1.0.0'])

      await PluginManager.init({ enabled: false })
      expect(PluginManager.logs.get(PLUGIN_ID)).to.deep.equal([])
    })
  })

  describe('plugin API v1', () => {
    // With full access the plugin runs inside the server, where the test can see its calls
    const v1Manifest = (overrides = {}) => exampleManifest({ apiVersion: 1, permissions: { fullAccess: true }, ...overrides })
    const getContext = (name = 'example') => calls(name, 'init')[0].args[0]

    it('should give the stable API instead of server internals', async () => {
      await writePlugin('example', v1Manifest())
      await PluginManager.init({ pluginsPath, enabled: true })

      const context = getContext()
      expect(context.apiVersion).to.equal(1)
      expect(context.plugin).to.deep.equal({ id: PLUGIN_ID, name: 'example', version: '1.0.0', path: Path.join(pluginsPath, 'example'), dataPath: Path.join(pluginsPath, '.data', PLUGIN_ID), isDev: false })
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
      expect(context.user).to.deep.equal({ id: 'u1', username: 'user', type: 'user', permissions: { update: false, delete: false, download: false, upload: false } })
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
        const { storage, events, users } = getContext()
        await Database.userModel.create({ id: 'u1', username: 'user', pash: 'hash', type: 'user', isActive: true, permissions: {}, bookmarks: [], extraData: {} })
        const userStorage = await users.storage('u1')
        await userStorage.set('version', 'one')
        // Not awaited: saved before the plugin starts again
        storage.set('version', 'one')
        await PluginManager.reloadPlugin(PLUGIN_ID)
        const current = calls('example', 'init')[1].args[0]
        expect(current.storage.get('version')).to.equal('one')
        await current.storage.set('version', 'two')

        // As in a timer that was not cleared, where an error would stop the server
        await storage.set('version', 'old')
        await storage.delete('version')
        await userStorage.set('version', 'old')
        await (await users.storage('u1')).set('version', 'old')
        events.on('libraryItem.added', () => {})
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).extraData).to.deep.equal({ version: 'two' })
        expect(await (await current.users.storage('u1')).get('version')).to.equal('one')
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
      const { plugin, message, needsApproval } = await PluginManager.installPluginFromFolder(folder, { source, approvedPermissions: FULL_ACCESS })

      expect(message).to.be.null
      expect(needsApproval).to.be.false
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

      const { plugin, message, needsApproval } = await PluginManager.installPluginFromFolder(await writeInstallFolder(exampleManifest({ version: '2.0.0' })), { source })
      expect(plugin.status).to.equal('disabled')
      expect(plugin.manifest.version).to.equal('2.0.0')
      expect(needsApproval).to.be.false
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
      const { plugin, message } = await PluginManager.installPluginFromFolder(folder, { source, approvedPermissions: FULL_ACCESS })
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

    describe('signatures', () => {
      const makeKey = () => {
        const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
        return { privateKey, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64') }
      }
      async function signFolder(folder, privateKey) {
        const manifest = JSON.parse(await fs.readFile(Path.join(folder, 'manifest.json'), 'utf8'))
        const { contentHash } = await hashPluginFolderWithContent(folder)
        await fs.writeFile(Path.join(folder, SIGNATURE_FILENAME), JSON.stringify(signRelease({ id: manifest.id, version: manifest.version, contentHash }, privateKey)))
        return folder
      }
      const keyA = makeKey()
      const keyB = makeKey()

      it('should pin the key of a signed plugin and refuse updates that are not signed with it', async () => {
        let folder = await signFolder(await writeInstallFolder(exampleManifest()), keyA.privateKey)
        let { plugin } = await PluginManager.installPluginFromFolder(folder, { source, approvedPermissions: FULL_ACCESS })
        expect(plugin.status).to.equal('running')
        expect(plugin.signature).to.deep.include({ status: 'valid', publicKey: keyA.publicKey })
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).signingKey).to.equal(keyA.publicKey)
        expect(PluginManager.toJSONForAdmin(plugin).signingKey).to.deep.equal({ publicKey: keyA.publicKey, keyId: getKeyId(keyA.publicKey) })

        folder = await writeInstallFolder(exampleManifest({ version: '2.0.0' }))
        let error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
        expect(error.status).to.equal(400)
        expect(error.message).to.match(/this version is not signed/)

        await signFolder(folder, keyB.privateKey)
        error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
        expect(error.message).to.match(/add it to the trusted keys/)
        // Refused before anything changed
        plugin = PluginManager.getPlugin(PLUGIN_ID)
        expect(plugin.manifest.version).to.equal('1.0.0')
        expect(plugin.status).to.equal('running')

        await PluginSigningManager.addTrustedKey({ publicKey: keyB.publicKey, name: 'New key' })
        ;({ plugin } = await PluginManager.installPluginFromFolder(folder, { source }))
        expect(plugin.manifest.version).to.equal('2.0.0')
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).signingKey).to.equal(keyB.publicKey)

        folder = await signFolder(await writeInstallFolder(exampleManifest({ version: '3.0.0' })), keyB.privateKey)
        ;({ plugin } = await PluginManager.installPluginFromFolder(folder, { source }))
        expect(plugin.manifest.version).to.equal('3.0.0')

        // Uninstalling without deleting the data keeps the key, deleting the data forgets it
        await PluginManager.uninstallPlugin(PLUGIN_ID)
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).signingKey).to.equal(keyB.publicKey)
        folder = await writeInstallFolder(exampleManifest({ version: '4.0.0' }))
        error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
        expect(error.message).to.match(/this version is not signed/)
        await PluginManager.installPluginFromFolder(await signFolder(folder, keyB.privateKey), { source })
        await PluginManager.uninstallPlugin(PLUGIN_ID, { deleteData: true })
        ;({ plugin } = await PluginManager.installPluginFromFolder(await writeInstallFolder(exampleManifest({ version: '5.0.0' })), { source, approvedPermissions: FULL_ACCESS }))
        expect(plugin.status).to.equal('running')
        expect(plugin.signature.status).to.equal('unsigned')
      })

      it('should refuse invalid signatures, and unsigned plugins when signatures are required', async () => {
        let folder = await signFolder(await writeInstallFolder(exampleManifest()), keyA.privateKey)
        await fs.writeFile(Path.join(folder, 'index.js'), `${TEST_PLUGIN_INDEX}\n// changed after signing`)
        let error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
        expect(error.message).to.match(/signature is not valid/)
        expect(await Database.pluginModel.findByPk(PLUGIN_ID)).to.be.null

        await PluginSigningManager.setRequireSignatures(true)
        folder = await writeInstallFolder(exampleManifest())
        error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
        expect(error.message).to.match(/must be signed/)

        // Signed, but with a key nobody trusts: anyone can make one
        await signFolder(folder, keyA.privateKey)
        error = await PluginManager.installPluginFromFolder(folder, { source, approvedPermissions: FULL_ACCESS, expectedKey: keyA.publicKey }).catch((e) => e)
        expect(error.status).to.equal(400)
        expect(error.message).to.match(/which is not trusted/)
        expect(await Database.pluginModel.findByPk(PLUGIN_ID)).to.be.null

        await PluginSigningManager.addTrustedKey({ publicKey: keyA.publicKey, name: 'Author' })
        const { plugin } = await PluginManager.installPluginFromFolder(folder, { source, approvedPermissions: FULL_ACCESS })
        expect(plugin.status).to.equal('running')
      })

      it('should refuse a release not signed with the key the repository lists', async () => {
        const folder = await signFolder(await writeInstallFolder(exampleManifest()), keyB.privateKey)
        const error = await PluginManager.installPluginFromFolder(folder, { source, expectedKey: keyA.publicKey }).catch((e) => e)
        expect(error.message).to.match(/repository lists key/)
        await signFolder(folder, keyA.privateKey)
        const { plugin } = await PluginManager.installPluginFromFolder(folder, { source, approvedPermissions: FULL_ACCESS, expectedKey: keyA.publicKey })
        expect(plugin.status).to.equal('running')
      })

      it('should apply the signing rules when changed files are approved', async () => {
        const folder = await signFolder(await writeInstallFolder(exampleManifest()), keyA.privateKey)
        await PluginManager.installPluginFromFolder(folder, { source, approvedPermissions: FULL_ACCESS })

        // Someone copies unsigned files into the plugin folder
        const pluginPath = Path.join(pluginsPath, PLUGIN_ID)
        await fs.rm(Path.join(pluginPath, SIGNATURE_FILENAME))
        let plugin = await PluginManager.reloadPlugin(PLUGIN_ID)
        expect(plugin.status).to.equal('awaitingApproval')
        expect(plugin.signature.status).to.equal('unsigned')
        const error = await PluginManager.enablePlugin(PLUGIN_ID, { hash: plugin.hash }).catch((e) => e)
        expect(error.status).to.equal(400)
        expect(error.message).to.match(/this version is not signed/)

        await signFolder(pluginPath, keyA.privateKey)
        plugin = await PluginManager.reloadPlugin(PLUGIN_ID)
        plugin = await PluginManager.enablePlugin(PLUGIN_ID, { hash: plugin.hash })
        expect(plugin.status).to.equal('running')
      })

      it('should refuse files that change after their signature was checked, and keep the installed version', async () => {
        await PluginManager.installPluginFromFolder(await signFolder(await writeInstallFolder(exampleManifest()), keyA.privateKey), { source, approvedPermissions: FULL_ACCESS })
        const folder = await signFolder(await writeInstallFolder(exampleManifest({ version: '2.0.0' })), keyA.privateKey)
        const checkSignature = PluginManager.checkSignature.bind(PluginManager)
        sinon.stub(PluginManager, 'checkSignature').callsFake(async (...args) => {
          await checkSignature(...args)
          await fs.writeFile(Path.join(folder, 'index.js'), TEST_PLUGIN_INDEX + '\n// changed\n')
        })
        const error = await PluginManager.installPluginFromFolder(folder, { source }).catch((e) => e)
        expect(error.status).to.equal(409)
        expect(error.message).to.match(/changed while the plugin was installed/)
        const plugin = PluginManager.getPlugin(PLUGIN_ID)
        expect(plugin.manifest.version).to.equal('1.0.0')
        expect(plugin.status).to.equal('running')
      })

      it('should refuse a signature that changes after it was checked', async () => {
        const folder = await signFolder(await writeInstallFolder(exampleManifest()), keyA.privateKey)
        const checkSignature = PluginManager.checkSignature.bind(PluginManager)
        sinon.stub(PluginManager, 'checkSignature').callsFake(async (...args) => {
          await checkSignature(...args)
          await signFolder(folder, keyB.privateKey)
        })
        const error = await PluginManager.installPluginFromFolder(folder, { source, approvedPermissions: FULL_ACCESS }).catch((e) => e)
        expect(error.status).to.equal(409)
        expect(await Database.pluginModel.findByPk(PLUGIN_ID)).to.be.null
      })

      it('should not check the signatures of development plugins', async () => {
        const devPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-dev-plugins-'))
        try {
          await PluginSigningManager.setRequireSignatures(true)
          await writePlugin('dev', exampleManifest(), TEST_PLUGIN_INDEX, { approve: false, basePath: devPath })
          await PluginManager.shutdown()
          await PluginManager.init({ pluginsPath, devPluginsPath: devPath, enabled: true, watchDevPlugins: false })
          const plugin = PluginManager.getPlugin(PLUGIN_ID)
          expect(plugin.status).to.equal('running')
          expect(plugin.signature).to.be.null
        } finally {
          await fs.rm(devPath, { recursive: true, force: true })
        }
      })
    })
  })

  describe('plugin API 1 features', () => {
    /**
     * index.js for plugins with jobs, routes, panels, metadata providers and settings for users.
     * Each hook records its call and does what global.__pluginTestBehavior[name][hook] says:
     * "throw", "hang", a function to call, or a value to return.
     */
    const FEATURE_PLUGIN_INDEX = `
const name = require('./manifest.json').name
const record = (hook, args) => {
  global.__pluginTestCalls = global.__pluginTestCalls || {}
  global.__pluginTestCalls[name] = global.__pluginTestCalls[name] || []
  global.__pluginTestCalls[name].push({ hook, args })
}
const run = async (hook, args) => {
  record(hook, args)
  const b = (global.__pluginTestBehavior?.[name] || {})[hook]
  if (b === 'throw') throw new Error(hook + ' exploded')
  if (b === 'hang') return new Promise(() => {})
  if (typeof b === 'function') return b(...args)
  return b
}
module.exports.init = (context) => run('init', [context])
for (const hook of ['onAction', 'onPanel', 'onJob', 'onRequest', 'onMetadataSearch', 'onUserConfigSave']) {
  module.exports[hook] = (...args) => run(hook, args)
}
`

    const featureManifest = (overrides = {}) => ({
      id: PLUGIN_ID,
      name: 'features',
      version: '1.0.0',
      apiVersion: 1,
      userConfig: {
        formFields: [
          { name: 'token', type: 'password', label: 'Token' },
          { name: 'libraries', type: 'library', label: 'Libraries', multiple: true },
          { name: 'shelf', type: 'text', label: 'Shelf', default: 'to-read' }
        ]
      },
      extensions: [
        { name: 'info', target: 'item.detail.panel', label: 'Info', labelKey: 'LabelInfo' },
        { name: 'seriesAction', target: 'series.actions', label: 'Series action' }
      ],
      jobs: [{ name: 'sync', label: 'Sync', schedule: '0 3 * * *' }],
      routes: [
        { method: 'GET', path: '/status', access: 'user' },
        { method: 'GET', path: '/items/latest', access: 'user' },
        { method: 'GET', path: '/items/:itemId', access: 'user' },
        { method: 'POST', path: '/items/:itemId/notes/:noteId', access: 'admin' }
      ],
      metadataProviders: [{ name: 'catalog', label: 'Local catalog' }],
      localization: { de: { LabelInfo: 'Info (de)', LabelOther: 'Andere' }, 'de-at': { LabelInfo: 'Info (at)' } },
      // Runs inside the server, where the test can see its calls
      permissions: { fullAccess: true },
      ...overrides
    })

    /** @type {import('../../../server/managers/PluginManager').PluginEntry} */
    let plugin
    let library
    let otherLibrary
    let reader
    let admin

    const createUser = (username, type, permissions = {}) => Database.userModel.create({ username, pash: 'hash', type, isActive: true, permissions: { ...Database.userModel.getDefaultPermissionsForUserType(type), ...permissions }, bookmarks: [], extraData: {} })
    const behave = (behavior) => (global.__pluginTestBehavior.features = { ...(global.__pluginTestBehavior.features || {}), ...behavior })
    const lastCall = (hook) => calls('features', hook).at(-1)

    beforeEach(async () => {
      library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
      otherLibrary = await Database.libraryModel.create({ name: 'Private', mediaType: 'book' })
      reader = await createUser('reader', 'user', { accessAllLibraries: false, librariesAccessible: [library.id] })
      admin = await createUser('admin', 'admin')
      sinon.spy(SocketAuthority, 'adminEmitter')

      await writePlugin('features', featureManifest(), FEATURE_PLUGIN_INDEX)
      await PluginManager.init({ pluginsPath, enabled: true })
      plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
    })

    describe('hooks', () => {
      const missingHookCases = [
        ['onPanel', { extensions: [{ name: 'info', target: 'item.detail.panel', label: 'Info' }] }, 'panel extensions'],
        ['onAction', { extensions: [{ name: 'act', target: 'author.actions', label: 'Act' }] }, 'action extensions'],
        ['onJob', { jobs: [{ name: 'sync', label: 'Sync', schedule: '0 3 * * *' }] }, 'jobs'],
        ['onRequest', { routes: [{ method: 'GET', path: '/status' }] }, 'routes'],
        ['onMetadataSearch', { metadataProviders: [{ name: 'catalog', label: 'Catalog' }] }, 'metadata providers']
      ]
      for (const [hook, manifestPart, what] of missingHookCases) {
        it(`should fail a plugin with ${what} and no ${hook} hook`, async () => {
          const id = randomPluginId()
          await writePlugin('missing', { id, name: 'missing', version: '1.0.0', apiVersion: 1, ...manifestPart }, 'module.exports.init = () => {}')
          await PluginManager.reloadAll()
          expect(PluginManager.getPlugin(id).error).to.equal(`index.js must export an "${hook}" function when the manifest has ${what}`)
        })
      }

      it('should fail a plugin that exports a hook that is not a function', async () => {
        const id = randomPluginId()
        await writePlugin('bad', { id, name: 'bad', version: '1.0.0', apiVersion: 1 }, 'module.exports.init = () => {}\nmodule.exports.onRequest = "nope"')
        await PluginManager.reloadAll()
        expect(PluginManager.getPlugin(id).error).to.equal('"onRequest" exported by index.js must be a function')
      })

      it('should abort the signal of a hook that times out', async () => {
        PluginManager.hookTimeoutMs = 30
        let signal = null
        behave({ onPanel: (context) => ((signal = context.signal), new Promise(() => {})) })
        const result = await PluginManager.getPanel(plugin, PluginManager.getExtension(plugin, 'info'), reader, { libraryItem: { id: 'li1' } })
        expect(result).to.deep.equal({ status: 504, error: 'The plugin took too long to respond' })
        expect(signal.aborted).to.be.true
      })

      it('should abort the signals of running hooks when the plugin stops, and stop waiting for them', async () => {
        let signal = null
        behave({ onPanel: (context) => ((signal = context.signal), new Promise(() => {})) })
        const panel = PluginManager.getPanel(plugin, PluginManager.getExtension(plugin, 'info'), reader, {})
        await flushEvents()
        expect(signal.aborted).to.be.false
        await PluginManager.disablePlugin(PLUGIN_ID)
        expect(signal.aborted).to.be.true
        expect(await panel).to.deep.equal({ status: 500, error: 'Plugin panel failed' })
        expect(Logger.warn.calledWithMatch(/"features" stopped while onPanel was running/)).to.be.true
      })
    })

    describe('panels', () => {
      const getPanel = () => PluginManager.getPanel(plugin, PluginManager.getExtension(plugin, 'info'), reader, { libraryItem: { id: 'li1' } })

      it('should pass the user, their settings and the item, and return the checked panel', async () => {
        behave({ onPanel: () => ({ title: 'Ratings', rows: [{ label: 'Average', value: 4.5 }], links: [{ label: 'Open', url: 'https://example.com/book' }] }) })
        expect(await getPanel()).to.deep.equal({ panel: { title: 'Ratings', text: null, rows: [{ label: 'Average', value: '4.5' }], links: [{ label: 'Open', url: 'https://example.com/book' }] } })
        const [context, extensionName, target] = lastCall('onPanel').args
        expect([extensionName, target]).to.deep.equal(['info', 'item.detail.panel'])
        expect(context.user).to.deep.equal({ id: reader.id, username: 'reader', type: 'user', permissions: { update: false, delete: false, download: true, upload: false } })
        expect(context.userConfig).to.deep.equal({ shelf: 'to-read' })
        expect(context.libraryItem).to.deep.equal({ id: 'li1' })
      })

      it('should return no panel for null and refuse invalid panels', async () => {
        behave({ onPanel: () => null })
        expect(await getPanel()).to.deep.equal({ panel: null })
        behave({ onPanel: () => ({ links: [{ label: 'Bad', url: 'javascript:alert(1)' }] }) })
        expect(await getPanel()).to.deep.equal({ status: 500, error: 'Plugin returned an invalid panel' })
        behave({ onPanel: 'throw' })
        expect(await getPanel()).to.deep.equal({ status: 500, error: 'Plugin panel failed' })
      })
    })

    describe('jobs', () => {
      const waitForJob = async () => {
        for (let i = 0; i < 100 && plugin.runningJobs.size; i++) await new Promise((resolve) => setTimeout(resolve, 5))
      }

      it('should run a job, save its last run and tell admins', async () => {
        behave({ onJob: () => ({ message: 'Synced 3 books' }) })
        const state = await PluginManager.startJob(plugin, 'sync', { trigger: 'manual', user: admin })
        expect(state).to.include({ trigger: 'manual', success: true, message: 'Synced 3 books' })
        expect(state.durationMs).to.be.a('number')

        const [context, jobName] = lastCall('onJob').args
        expect(jobName).to.equal('sync')
        expect(context.signal).to.be.an.instanceOf(AbortSignalClass)
        expect(context.user).to.be.undefined

        const saved = await Database.pluginModel.findByPk(PLUGIN_ID)
        expect(saved.jobState.sync).to.deep.equal(state)
        const job = PluginManager.toJSONForAdmin(plugin).jobs[0]
        expect(job).to.include({ name: 'sync', schedule: '0 3 * * *', isRunning: false, runningSince: null })
        expect(job.lastRun).to.deep.equal(state)

        const events = SocketAuthority.adminEmitter.getCalls().filter((call) => call.args[0] === 'plugin_job_updated')
        expect(events.map((call) => call.args[1].job.isRunning)).to.deep.equal([true, false])
        expect(events[0].args[1].pluginId).to.equal(PLUGIN_ID)
      })

      it('should record failures, errors and time outs', async () => {
        behave({ onJob: () => ({ error: 'Hardcover is down' }) })
        expect(await PluginManager.startJob(plugin, 'sync', { trigger: 'manual' })).to.include({ success: false, message: 'Hardcover is down' })
        behave({ onJob: 'throw' })
        expect(await PluginManager.startJob(plugin, 'sync', { trigger: 'manual' })).to.include({ success: false, message: 'The job threw an error, see the server log' })
        PluginManager.jobTimeoutMs = 30
        behave({ onJob: 'hang' })
        expect(await PluginManager.startJob(plugin, 'sync', { trigger: 'manual' })).to.include({ success: false, message: 'Timed out after 0.03 seconds. It runs again once this run has stopped. Reload the plugin to stop it now.' })
      })

      it('should not run a job again while a run that timed out goes on', async () => {
        PluginManager.jobTimeoutMs = 30
        let finish = null
        behave({ onJob: () => new Promise((resolve) => (finish = resolve)) })
        const state = await PluginManager.startJob(plugin, 'sync', { trigger: 'schedule' })
        expect(state.success).to.be.false

        // Admins see the failure, and that it is still running
        const job = PluginManager.getJobJSON(plugin, plugin.manifest.jobs[0])
        expect(job.isRunning).to.be.true
        expect(job.lastRun.message).to.match(/Timed out/)
        plugin.jobTasks[0].now()
        await flushEvents()
        expect(calls('features', 'onJob')).to.have.length(1)

        finish()
        await waitForJob()
        behave({ onJob: () => ({ message: 'ok' }) })
        expect(await PluginManager.startJob(plugin, 'sync', { trigger: 'manual' })).to.include({ success: true, message: 'ok' })
      })

      it('should finish a job and log why when its last run cannot be saved', async () => {
        sinon.stub(plugin.instance, 'save').rejects(new Error('SQLITE_BUSY'))
        behave({ onJob: () => ({ message: 'ok' }) })
        expect((await PluginManager.startJob(plugin, 'sync', { trigger: 'manual' })).success).to.be.true
        expect(plugin.runningJobs.size).to.equal(0)
        expect(Logger.error.calledWithMatch(/Failed to save the last run of job "sync"/)).to.be.true
      })

      it('should not run a job twice at the same time', async () => {
        let finish = null
        behave({ onJob: () => new Promise((resolve) => (finish = resolve)) })
        const running = PluginManager.startJob(plugin, 'sync', { trigger: 'manual' })
        expect(() => PluginManager.startJob(plugin, 'sync', { trigger: 'manual' })).to.throw('The job is already running')
        expect(PluginManager.getJobJSON(plugin, plugin.manifest.jobs[0]).isRunning).to.be.true

        // A scheduled run while it runs is skipped
        plugin.jobTasks[0].now()
        await flushEvents()
        expect(calls('features', 'onJob')).to.have.length(1)
        expect(Logger.warn.calledWithMatch(/Skipped job "sync" of plugin "features": it is still running/)).to.be.true

        finish()
        await running
        expect(() => PluginManager.startJob(plugin, 'nope', { trigger: 'manual' })).to.throw('Job not found')
      })

      it('should run on schedule while the plugin runs and stop with it', async () => {
        expect(plugin.jobTasks).to.have.length(1)
        const taskName = plugin.jobTasks[0].options.name
        expect(cron.getTasks().has(taskName)).to.be.true

        plugin.jobTasks[0].now()
        await flushEvents()
        await waitForJob()
        expect(lastCall('onJob')).to.exist
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).jobState.sync.trigger).to.equal('schedule')

        await PluginManager.disablePlugin(PLUGIN_ID)
        expect(cron.getTasks().has(taskName)).to.be.false
        const stopped = PluginManager.getPlugin(PLUGIN_ID)
        expect(() => PluginManager.startJob(stopped, 'sync', { trigger: 'manual' })).to.throw('The plugin is not running')
        // The last run is kept
        expect(PluginManager.toJSONForAdmin(stopped).jobs[0].lastRun.trigger).to.equal('schedule')
      })
    })

    describe('routes', () => {
      it('should match routes in manifest order with decoded params', () => {
        const match = (method, path) => {
          const found = PluginManager.matchRoute(plugin, method, path)
          return found ? [found.route.path, found.params] : null
        }
        expect(match('GET', '/status')).to.deep.equal(['/status', {}])
        expect(match('GET', '/status/')).to.deep.equal(['/status', {}])
        expect(match('GET', '/items/latest')).to.deep.equal(['/items/latest', {}])
        expect(match('GET', '/items/a%20b%2Fc')).to.deep.equal(['/items/:itemId', { itemId: 'a b/c' }])
        expect(match('POST', '/items/1/notes/2')).to.deep.equal(['/items/:itemId/notes/:noteId', { itemId: '1', noteId: '2' }])
        expect(match('POST', '/status')).to.be.null
        expect(match('GET', '/items')).to.be.null
        expect(match('GET', '/items//')).to.be.null
        expect(match('GET', '/items/%E0%A4%A')).to.be.null
        expect(match('GET', '/Status')).to.be.null
      })

      it('should check who can call a route', () => {
        const route = (access) => ({ method: 'GET', path: '/', access })
        expect(PluginManager.checkUserCanUseRoute(reader, route('user'))).to.be.true
        expect(PluginManager.checkUserCanUseRoute(reader, route('admin'))).to.be.false
        expect(PluginManager.checkUserCanUseRoute(admin, route('admin'))).to.be.true
        expect(PluginManager.checkUserCanUseRoute(admin, route('root'))).to.be.false
        expect(PluginManager.checkUserCanUseRoute(admin, route('something else'))).to.be.false
      })

      it('should pass the request and user to onRequest and check the response', async () => {
        const { route } = PluginManager.matchRoute(plugin, 'GET', '/status')
        const request = { method: 'GET', path: '/status', route: '/status', params: {}, query: { verbose: '1' }, body: null, headers: {} }
        behave({ onRequest: (context, req) => ({ status: 201, body: { user: context.user.username, query: req.query } }) })
        expect(await PluginManager.handleRequest(plugin, route, reader, request)).to.deep.equal({ status: 201, json: JSON.stringify({ user: 'reader', query: { verbose: '1' } }) })

        behave({ onRequest: () => undefined })
        expect(await PluginManager.handleRequest(plugin, route, reader, request)).to.deep.equal({ status: 204, json: null })
        behave({ onRequest: () => ({ status: 99 }) })
        expect(await PluginManager.handleRequest(plugin, route, reader, request)).to.deep.equal({ status: 500, error: 'Plugin route returned an invalid response' })
        behave({ onRequest: () => ({ ok: true }) })
        expect(await PluginManager.handleRequest(plugin, route, reader, request)).to.deep.equal({ status: 500, error: 'Plugin route returned an invalid response' })
        behave({ onRequest: 'throw' })
        expect(await PluginManager.handleRequest(plugin, route, reader, request)).to.deep.equal({ status: 500, error: 'Plugin route failed' })
        PluginManager.hookTimeoutMs = 30
        behave({ onRequest: 'hang' })
        expect(await PluginManager.handleRequest(plugin, route, reader, request)).to.deep.equal({ status: 504, error: 'The plugin took too long to respond' })
      })
    })

    describe('metadata providers', () => {
      const slug = `plugin-${PLUGIN_ID}-catalog`

      it('should list the providers of running plugins', async () => {
        expect(PluginManager.getMetadataProviders('book')).to.deep.equal([{ value: slug, text: 'Local catalog' }])
        expect(PluginManager.getMetadataProviders('podcast')).to.deep.equal([])
        expect(PluginManager.getMetadataProvider(slug).provider.name).to.equal('catalog')
        expect(PluginManager.getMetadataProvider(`plugin-${PLUGIN_ID}-other`)).to.be.null
        expect(PluginManager.getMetadataProvider(`plugin-${PLUGIN_ID}catalog`)).to.be.null
        expect(PluginManager.toJSONForAdmin(plugin).metadataProviders).to.deep.equal([{ name: 'catalog', label: 'Local catalog', mediaType: 'book', id: slug }])

        await PluginManager.disablePlugin(PLUGIN_ID)
        expect(PluginManager.getMetadataProviders('book')).to.deep.equal([])
        expect(PluginManager.isMetadataProviderSlug(slug)).to.be.true
        expect(await PluginManager.searchMetadata(slug, { title: 'Dune' })).to.deep.equal([])
      })

      it('should search with onMetadataSearch and clean up the matches', async () => {
        behave({ onMetadataSearch: () => [{ title: 'Dune', author: ['Frank Herbert'], publishedYear: 1965, genres: 'Sci-Fi, Classic', description: '<p>Spice</p><script>x</script>', unknown: 1 }, 'not a match', {}] })
        const matches = await PluginManager.searchMetadata(slug, { title: 'Dune', author: 'Herbert', asin: 'B0' })
        expect(matches).to.deep.equal([{ title: 'Dune', author: 'Frank Herbert', publishedYear: '1965', genres: ['Sci-Fi', 'Classic'], description: '<p>Spice</p>' }])
        const [context, providerName, query] = lastCall('onMetadataSearch').args
        expect(providerName).to.equal('catalog')
        expect(query).to.deep.equal({ title: 'Dune', author: 'Herbert', isbn: null, asin: 'B0', mediaType: 'book' })
        expect(context.signal).to.be.an.instanceOf(AbortSignalClass)

        // Only text reaches the plugin, whatever the caller passed
        await PluginManager.searchMetadata(slug, { title: ' Dune ', author: '', isbn: {}, asin: 5 })
        expect(lastCall('onMetadataSearch').args[2]).to.deep.equal({ title: 'Dune', author: null, isbn: null, asin: null, mediaType: 'book' })

        behave({ onMetadataSearch: 'throw' })
        expect(await PluginManager.searchMetadata(slug, { title: 'Dune' })).to.deep.equal([])
        behave({ onMetadataSearch: () => ({ matches: [] }) })
        expect(await PluginManager.searchMetadata(slug, { title: 'Dune' })).to.deep.equal([])
      })
    })

    describe('settings and storage for users', () => {
      it("should save a user's settings, keep their password and leave out libraries they cannot access", async () => {
        behave({ onUserConfigSave: () => ({ message: 'Connected' }) })
        const result = await PluginManager.saveUserConfig(plugin, reader, { token: 'secret', libraries: [library.id, otherLibrary.id, 'missing'], shelf: 'reading' })
        expect(result).to.deep.equal({ success: true, message: 'Connected' })
        const [context, values] = lastCall('onUserConfigSave').args
        expect(values).to.deep.equal({ token: 'secret', libraries: [library.id], shelf: 'reading' })
        expect(context.user.username).to.equal('reader')
        // userConfig in the hook is what was saved before
        expect(context.userConfig).to.deep.equal({ shelf: 'to-read' })

        expect(await PluginManager.saveUserConfig(plugin, reader, { token: '', libraries: [], shelf: 'done' })).to.deep.equal({ success: true, message: 'Connected' })
        const userData = await PluginManager.getUserData(plugin, reader.id)
        expect(userData.config).to.deep.equal({ token: 'secret', libraries: [], shelf: 'done' })

        const [settings] = await PluginManager.getUserSettings(reader)
        expect(settings).to.include({ id: PLUGIN_ID, name: 'features' })
        expect(settings.config).to.deep.equal({ libraries: [], shelf: 'done' })
        expect(settings.secretsSet).to.deep.equal(['token'])
        expect(settings.userConfig.formFields).to.have.length(3)
        // Admins have their own settings
        expect((await PluginManager.getUserSettings(admin))[0].config).to.deep.equal({ shelf: 'to-read' })
      })

      it('should let onUserConfigSave reject settings and report invalid values', async () => {
        behave({ onUserConfigSave: () => ({ error: 'Invalid token' }) })
        expect(await PluginManager.saveUserConfig(plugin, reader, { token: 'bad' })).to.deep.equal({ success: false, message: 'Invalid token' })
        expect(await PluginManager.getUserData(plugin, reader.id)).to.be.null
        expect((await PluginManager.saveUserConfig(plugin, reader, { shelf: 5 })).errors).to.deep.equal(['"Shelf" must be a string'])
      })

      it("should give hooks the user's storage and settings, and jobs every user's", async () => {
        await PluginManager.saveUserConfig(plugin, reader, { token: 'r-token' })
        behave({ onPanel: async (context) => (await Promise.all([context.userStorage.set('a', 1), context.userStorage.set('b', 2)]), null) })
        await PluginManager.getPanel(plugin, PluginManager.getExtension(plugin, 'info'), reader, {})
        await PluginManager.getPanel(plugin, PluginManager.getExtension(plugin, 'info'), admin, {})

        let users = null
        let readerStorage = null
        behave({
          onJob: async (context) => {
            users = await context.users.listWithConfig()
            const storage = await context.users.storage(reader.id)
            await storage.set('c', 3)
            readerStorage = storage.getAll()
            expect(await context.users.getConfig(admin.id)).to.deep.equal({ shelf: 'to-read' })
            expect(await context.users.getConfig('missing')).to.be.null
            expect(await context.users.storage('missing').catch((error) => error.message)).to.equal('User "missing" not found')
          }
        })
        const state = await PluginManager.startJob(plugin, 'sync', { trigger: 'manual' })
        expect(state.success, state.message).to.be.true
        // The admin has storage but no saved settings. Fields left out of a save are cleared, as in the form.
        expect(users).to.deep.equal([{ user: { id: reader.id, username: 'reader', type: 'user' }, config: { token: 'r-token', libraries: [], shelf: '' } }])
        expect(readerStorage).to.deep.equal({ a: 1, b: 2, c: 3 })
        expect((await PluginManager.getUserData(plugin, admin.id)).storage).to.deep.equal({ a: 1, b: 2 })
        expect(PluginManager.storageQueues.size).to.equal(0)
      })

      it("should delete a user's data with the user and with the plugin data", async () => {
        await PluginManager.saveUserConfig(plugin, reader, { token: 'r-token' })
        await PluginManager.saveUserConfig(plugin, admin, { token: 'a-token' })
        await reader.destroy()
        expect(await Database.pluginUserDataModel.count()).to.equal(1)
        await PluginManager.uninstallPlugin(PLUGIN_ID, { deleteData: true })
        expect(await Database.pluginUserDataModel.count()).to.equal(0)
      })
    })

    describe('getPluginsForUser', () => {
      it("should include the plugin's strings for the language and whether it has settings for users", () => {
        const [forReader] = PluginManager.getPluginsForUser(reader, { language: 'de-AT' })
        expect(forReader.strings).to.deep.equal({ LabelInfo: 'Info (at)', LabelOther: 'Andere' })
        expect(forReader.hasUserConfig).to.be.true
        expect(forReader.extensions.map((ext) => [ext.name, ext.target, ext.labelKey])).to.deep.equal([
          ['info', 'item.detail.panel', 'LabelInfo'],
          ['seriesAction', 'series.actions', undefined]
        ])
        expect(PluginManager.getPluginsForUser(reader, { language: 'de' })[0].strings).to.deep.equal({ LabelInfo: 'Info (de)', LabelOther: 'Andere' })
        expect(PluginManager.getPluginsForUser(reader, { language: 'fr' })[0].strings).to.deep.equal({})
        expect(PluginManager.getPluginsForUser(reader)[0].strings).to.deep.equal({})
        expect(PluginManager.getStrings({ de: { A: 'a' } }, 'constructor')).to.deep.equal({})
        expect(PluginManager.getStrings({ de: { A: 'a' } }, 'de-toString')).to.deep.equal({ A: 'a' })
      })

      it('should include plugins that only have settings for users', async () => {
        await writePlugin('features', featureManifest({ extensions: [] }), FEATURE_PLUGIN_INDEX)
        await PluginManager.reloadPlugin(PLUGIN_ID)
        await PluginManager.enablePlugin(PLUGIN_ID, { hash: PluginManager.getPlugin(PLUGIN_ID).hash })
        expect(PluginManager.getPluginsForUser(reader).map((p) => [p.name, p.extensions.length, p.hasUserConfig])).to.deep.equal([['features', 0, true]])
      })
    })
  })

  describe('getCapabilities', () => {
    it('should list what the server accepts in manifests and plugin pages', () => {
      const { EXTENSION_TARGETS, PANEL_EXTENSION_TARGETS, FORM_FIELD_TYPES } = require('../../../server/utils/pluginManifest')
      const { PAGE_BLOCK_TYPES } = require('../../../server/utils/pluginResults')
      const capabilities = PluginManager.getCapabilities()
      expect(capabilities).to.deep.equal({
        version: 1,
        extensionTargets: EXTENSION_TARGETS,
        panelTargets: PANEL_EXTENSION_TARGETS,
        pageBlockTypes: [...PAGE_BLOCK_TYPES, 'frame'],
        formFieldTypes: FORM_FIELD_TYPES
      })
      for (const target of capabilities.panelTargets) {
        expect(capabilities.extensionTargets).to.include(target)
      }
    })

    it('should return copies that callers can change', () => {
      PluginManager.getCapabilities().extensionTargets.push('changed')
      expect(PluginManager.getCapabilities().extensionTargets).to.not.include('changed')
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

      // The longest details still make a valid panel row
      await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'reportItem'), { user, libraryItem }, { issue: 'other', details: 'x'.repeat(2000) })
      const { panel, error } = await PluginManager.getPanel(plugin, PluginManager.getExtension(plugin, 'reportsPanel'), { ...user, type: 'admin' }, { libraryItem })
      expect(error).to.equal(undefined)
      expect(panel.rows.map((row) => row.value.length)).to.deep.equal([2000, 'audio: Crackling'.length])
      expect(panel.rows[0].value.endsWith('…')).to.be.true
    })

    it('should reject a webhook URL that is not http(s)', async () => {
      const plugin = PluginManager.getLoadedPlugin(exampleId)
      // The pattern of the form field catches other protocols before the plugin is called
      const notHttp = await PluginManager.saveConfig(plugin, { webhookUrl: 'ftp://example.com', notifyOnFinished: false })
      expect(notHttp.success).to.be.false
      expect(notHttp.errors).to.deep.equal(['"Webhook URL" is not in the expected format'])
      // onConfigSave catches what matches the pattern but is not a URL
      const notUrl = await PluginManager.saveConfig(plugin, { webhookUrl: 'http://exa mple.com', notifyOnFinished: false })
      expect(notUrl.success).to.be.false
      expect(notUrl.message).to.equal('Webhook URL must be a valid http(s) URL')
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

    it('should give reports saved by version 1.0.0 an id when it starts', async () => {
      const oldReport = { libraryItemId: 'li1', libraryId: 'lib1', title: 'A Book', issue: 'audio', details: null, userId: 'u1', username: 'reader', createdAt: 1 }
      await approveInDb(exampleId, PluginManager.getPlugin(exampleId).hash, { extraData: { reports: [oldReport] } })
      await PluginManager.reloadPlugin(exampleId)
      const plugin = PluginManager.getLoadedPlugin(exampleId)
      expect(plugin.instance.extraData.reports).to.have.length(1)
      expect(plugin.instance.extraData.reports[0]).to.include(oldReport)
      expect(plugin.instance.extraData.reports[0].id).to.match(/^[0-9a-f-]{36}$/)

      const { content } = await PluginManager.getPageContent(plugin, plugin.manifest.pages[0], { id: 'a1', username: 'admin', type: 'admin' })
      expect(content.blocks[1].rows[0].id).to.equal(plugin.instance.extraData.reports[0].id)
    })

    it('should list reports on its page and resolve them there', async () => {
      const plugin = PluginManager.getLoadedPlugin(exampleId)
      const page = plugin.manifest.pages[0]
      const admin = { id: 'a1', username: 'admin', type: 'admin', isAdminOrUp: true, isRoot: false }
      const user = { id: 'u1', username: 'reader', type: 'user' }
      const libraryItem = { id: 'li1', toOldJSONExpanded: () => ({ id: 'li1', libraryId: 'lib1', media: { metadata: { title: 'A Book' } } }) }
      await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'reportItem'), { user, libraryItem }, { issue: 'audio', details: 'x'.repeat(400) })

      const { content } = await PluginManager.getPageContent(plugin, page, admin, { language: 'de' })
      expect(content.title).to.equal('Problemmeldungen')
      expect(content.blocks.map((block) => block.type)).to.deep.equal(['stats', 'table', 'buttons', 'heading', 'text'])
      expect(content.blocks[0].items.map((item) => item.value)).to.deep.equal(['1', '1', '1'])
      const [row] = content.blocks[1].rows
      expect(row.cells.slice(1)).to.deep.equal(['A Book', 'audio', 'reader', `${'x'.repeat(299)}…`])
      expect(content.blocks[4]).to.include({ style: 'warning' })

      // With a webhook URL the page has a form to test it
      await PluginManager.saveConfig(plugin, { webhookUrl, notifyOnFinished: false })
      const tested = await PluginManager.runPageAction(plugin, page, admin, { action: 'testWebhook', values: { message: 'Hello' } })
      expect(tested).to.deep.equal({ success: true, message: 'Test sent' })
      expect(webhookBodies.at(-1)).to.deep.equal({ event: 'test', message: 'Hello', username: 'admin' })

      const resolved = await PluginManager.runPageAction(plugin, page, admin, { action: 'resolve', rowId: row.id })
      expect(resolved).to.deep.equal({ success: true, message: 'Report resolved' })
      expect(plugin.instance.extraData.reports).to.deep.equal([])
      // The row is no longer on the page, so its action cannot run again
      const again = await PluginManager.runPageAction(plugin, page, admin, { action: 'resolve', rowId: row.id })
      expect(again.status).to.equal(404)
    })
  })
})
