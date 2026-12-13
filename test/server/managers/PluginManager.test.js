const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')
const { symlinkFolder } = require('../symlinkTestUtils')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const PluginManager = require('../../../server/managers/PluginManager')

const PLUGIN_ID = 'e6205690-916c-4add-9a2b-2548266996ef'
const PLUGIN_ID_2 = '0f5c2a4e-3b1d-4c55-9a77-6a0d8f1c2b3e'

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
}
module.exports.onAction = async (context, actionName, target, data) => {
  record('onAction', [context, actionName, target, data])
  const b = behavior('onAction')
  if (b === 'throw') throw new Error('action exploded')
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

  async function writePlugin(dirname, manifest, indexJs = TEST_PLUGIN_INDEX) {
    const dir = Path.join(pluginsPath, dirname)
    await fs.mkdir(dir, { recursive: true })
    if (manifest !== null) {
      await fs.writeFile(Path.join(dir, 'manifest.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest))
    }
    if (indexJs !== null) {
      await fs.writeFile(Path.join(dir, 'index.js'), indexJs)
    }
  }

  const calls = (name, hook) => (global.__pluginTestCalls?.[name] || []).filter((c) => !hook || c.hook === hook)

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
      await writePlugin('b-no-index', exampleManifest({ id: PLUGIN_ID_2 }), null)
      await writePlugin('c-bad-json', '{ not json')
      await writePlugin('d-invalid-manifest', exampleManifest({ id: 'not-a-uuid' }))
      await writePlugin('e-no-init', exampleManifest({ id: PLUGIN_ID_2 }), 'module.exports = {}')
      await writePlugin('f-syntax-error', exampleManifest({ id: PLUGIN_ID_2 }), 'module.exports = {')
      await writePlugin('g-server-version', exampleManifest({ id: PLUGIN_ID_2, requiredServerVersion: '>=99.0.0' }))
      await writePlugin('h-no-onaction', exampleManifest({ id: PLUGIN_ID_2 }), 'module.exports.init = () => {}')
      await writePlugin('z-valid', exampleManifest())
      await fs.writeFile(Path.join(pluginsPath, 'not-a-folder.txt'), 'ignored')

      await PluginManager.init({ pluginsPath, enabled: true })

      expect(PluginManager.plugins.map((p) => p.dirname)).to.deep.equal(['a-no-manifest', 'b-no-index', 'c-bad-json', 'd-invalid-manifest', 'e-no-init', 'f-syntax-error', 'g-server-version', 'h-no-onaction', 'z-valid'])
      const errors = Object.fromEntries(PluginManager.plugins.map((p) => [p.dirname, p.error]))
      expect(errors['a-no-manifest']).to.equal('manifest.json not found')
      expect(errors['b-no-index']).to.equal('index.js not found')
      expect(errors['c-bad-json']).to.match(/not valid JSON/)
      expect(errors['d-invalid-manifest']).to.match(/"id" must be a UUID/)
      expect(errors['e-no-init']).to.match(/must export an "init" function/)
      expect(errors['f-syntax-error']).to.be.a('string')
      expect(errors['g-server-version']).to.match(/Requires server version/)
      expect(errors['h-no-onaction']).to.match(/"onAction"/)
      expect(errors['z-valid']).to.be.null

      expect(PluginManager.loadedPlugins.map((p) => p.dirname)).to.deep.equal(['z-valid'])
    })

    it('should reject a second plugin with the same id', async () => {
      await writePlugin('first', exampleManifest())
      await writePlugin('second', exampleManifest({ name: 'example-copy' }))
      await PluginManager.init({ pluginsPath, enabled: true })

      expect(PluginManager.loadedPlugins.map((p) => p.dirname)).to.deep.equal(['first'])
      expect(PluginManager.plugins[1].error).to.match(/already loaded from "first"/)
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
      expect(await Database.pluginModel.count()).to.equal(0)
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
        expect(result).to.deep.equal({ success: false, message: null, threw: true })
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

    it('toJSONForAdmin should include config and load status', () => {
      const json = PluginManager.toJSONForAdmin(plugin)
      expect(json.id).to.equal(PLUGIN_ID)
      expect(json.isLoaded).to.be.true
      expect(json.error).to.be.null
      expect(json.config).to.deep.equal({ enable: true })
      expect(json.manifest.extensions).to.have.length(2)
    })
  })
})
