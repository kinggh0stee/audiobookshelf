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
const { hashPluginFolder } = require('../../../server/utils/pluginFiles')
const { MAX_RUNNING_API_CALLS } = require('../../../server/utils/pluginProcess')

const PLUGIN_ID = '1f0a6f0e-3d0b-4a53-9d3c-5b7f0c8f2a11'

describe('Limits of plugins in their own process', function () {
  // Each test starts Node.js processes
  this.timeout(20000)

  /** @type {string} */
  let pluginsPath

  /**
   * Write and approve a plugin with an action, then start the plugin system
   *
   * @param {string} onAction body of an async function (context)
   * @param {Object} [manifestOverrides]
   * @param {Object} [initOptions] for PluginManager.init
   */
  async function startPlugin(onAction, manifestOverrides = {}, initOptions = {}) {
    const dir = Path.join(pluginsPath, 'limits')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(Path.join(dir, 'manifest.json'), JSON.stringify({ id: PLUGIN_ID, name: 'limits', version: '1.0.0', apiVersion: 1, extensions: [{ name: 'run', target: 'item.detail.actions', label: 'Run' }], ...manifestOverrides }))
    await fs.writeFile(Path.join(dir, 'index.js'), `module.exports.init = () => {}\nmodule.exports.onAction = async (context) => {\n${onAction}\n}`)
    await Database.pluginModel.create({ id: PLUGIN_ID, name: 'limits', version: '1.0.0', approvedHash: await hashPluginFolder(dir), isEnabled: true })
    await PluginManager.init({ pluginsPath, enabled: true, devPluginsPath: null, ...initOptions })
    return PluginManager.getPlugin(PLUGIN_ID)
  }

  const run = (plugin) => PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'run'), { user: { id: 'u1', username: 'reader', type: 'user' }, libraryItem: null }, {})

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    pluginsPath = await fs.realpath(await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-limits-test-')))
    for (const level of ['info', 'debug', 'warn', 'error']) sinon.stub(Logger, level)
  })

  afterEach(async () => {
    await PluginManager.init({ enabled: false })
    sinon.restore()
    await fs.rm(pluginsPath, { recursive: true, force: true })
    await Database.sequelize.close()
  })

  it('should not keep output without line ends in memory, or write everything a plugin logs to the server log', async () => {
    const plugin = await startPlugin(`
      const mb = 'a'.repeat(1024 * 1024)
      for (let i = 0; i < 200; i++) await new Promise((resolve) => process.stdout.write(mb, resolve))
      for (let i = 0; i < 20000; i++) context.log.info('line ' + i)
      for (let i = 0; i < 20000; i++) console.error('error ' + i)
      return { message: 'done' }`)
    const before = process.memoryUsage().rss
    expect(await run(plugin)).to.deep.include({ success: true, message: 'done' })
    // Without a limit the 200 MB line alone stays in memory
    expect((process.memoryUsage().rss - before) / 1024 / 1024).to.be.below(150)

    const lines = ['info', 'debug', 'warn', 'error'].flatMap((level) => Logger[level].args)
    expect(lines.length).to.be.within(1000, 1100)
    expect(lines.some((args) => /logging too much/.test(args.join(' ')))).to.be.true
    expect(plugin.status).to.equal('running')

    await PluginManager.init({ enabled: false })
    expect(Logger.warn.calledWithMatch(sinon.match(/\d+ log line\(s\) were left out/))).to.be.true
  })

  for (const [where, permissions] of [
    ['in its own process', {}],
    ['inside the server', { fullAccess: true }]
  ]) {
    it(`should not lose storage updates made at the same time by a plugin ${where}`, async () => {
      const plugin = await startPlugin(
        `
        const errors = []
        // What plugins did without update: each write starts from the same old list
        await Promise.all(Array.from({ length: 20 }, (_, i) => context.storage.set('list', [...(context.storage.get('list') || []), i])))
        const results = [context.storage.get('list').length]
        await context.storage.delete('list')
        for (const open of [() => context.storage, () => context.userStorage, () => context.users.storage(context.user.id)]) {
          await Promise.all(Array.from({ length: 20 }, async (_, i) => (await open()).update('list', (list = []) => [...list, i])))
          results.push((await open()).get('list')?.length)
          await (await open()).update('list', async () => []).catch((error) => errors.push(error.message))
          await (await open()).update('list', () => { throw new Error('mine') }).catch((error) => errors.push(error.message))
        }
        await context.storage.update('list', () => undefined)
        return { message: JSON.stringify({ results, errors: [...new Set(errors)], left: Object.keys(context.storage.getAll()) }) }`,
        { permissions }
      )
      const reader = await Database.userModel.create({ username: 'reader', pash: 'hash', type: 'user', isActive: true, permissions: {}, bookmarks: [], extraData: {} })
      const result = await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'run'), { user: reader, libraryItem: null }, {})
      const userData = await PluginManager.getUserData(plugin, reader.id)
      expect(JSON.parse(result.message)).to.deep.equal({
        // context.userStorage is what was stored when the hook started, until it writes
        results: [1, 20, 20, 40],
        errors: ['The function for update cannot be async: get what it needs first', 'mine'],
        left: []
      })
      expect(userData.storage.list).to.have.length(40)
    })
  }

  for (const [where, permissions] of [
    ['in its own process', { libraryItems: true }],
    ['inside the server', { fullAccess: true }]
  ]) {
    it(`should tell a plugin ${where} what the user can see and do`, async () => {
      const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
      const other = await Database.libraryModel.create({ name: 'Hidden', mediaType: 'book' })
      const createItem = async (libraryId, values = {}) => {
        const folder = await Database.libraryFolderModel.create({ path: '/books', libraryId })
        const book = await Database.bookModel.create({ title: 'Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [], ...values })
        return (await Database.libraryItemModel.create({ libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId, libraryFolderId: folder.id })).id
      }
      const ids = { visible: await createItem(library.id), hidden: await createItem(other.id), explicit: await createItem(library.id, { explicit: true }) }
      const reader = await Database.userModel.create({
        username: 'reader',
        pash: 'hash',
        type: 'user',
        isActive: true,
        permissions: { ...Database.userModel.getDefaultPermissionsForUserType('user'), accessAllLibraries: false, librariesAccessible: [library.id] },
        bookmarks: [],
        extraData: {}
      })
      const plugin = await startPlugin(
        `
        const ids = ${JSON.stringify(ids)}
        const found = async (options) => {
          const names = []
          for (const [name, id] of Object.entries(ids)) if (await context.libraryItems.get(id, options)) names.push(name)
          return names
        }
        return { message: JSON.stringify({
          all: await found(),
          reader: await found({ userId: context.user.id }),
          missing: await found({ userId: undefined }),
          unknown: await found({ userId: 'nobody' }),
          mistake: await context.libraryItems.get(ids.visible, context.user.id).catch((error) => error.message),
          permissions: context.user.permissions
        }) }`,
        { permissions }
      )
      const result = await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'run'), { user: reader, libraryItem: null }, {})
      expect(JSON.parse(result.message)).to.deep.equal({
        all: ['visible', 'hidden', 'explicit'],
        reader: ['visible'],
        missing: [],
        unknown: [],
        mistake: 'The options of libraryItems.get must be an object, like { userId: context.user.id }',
        permissions: { update: false, delete: false, download: true, upload: false }
      })
    })
  }

  it('should not start when a symlink leads out of the plugin folder, because the plugin could read what it leads to', async () => {
    const outside = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-limits-outside-'))
    const dir = Path.join(pluginsPath, 'limits')
    const readSecret = (folder) => `return { message: require('fs').readFileSync(${JSON.stringify(Path.join(dir, folder, 'secret.txt'))}, 'utf8') }`
    try {
      await fs.writeFile(Path.join(outside, 'secret.txt'), 'secret')
      for (const folder of ['data', '.git']) {
        await Database.pluginModel.destroy({ where: {} })
        await fs.rm(dir, { recursive: true, force: true })
        await fs.mkdir(dir)
        if (folder === '.git') {
          // Files of git are not part of the hash, but the plugin can read them
          await fs.mkdir(Path.join(dir, '.git'))
          await symlinkFolder(outside, Path.join(dir, '.git', 'data'))
        } else await symlinkFolder(outside, Path.join(dir, 'data'))
        const plugin = await startPlugin(readSecret(folder === '.git' ? '.git/data' : 'data'))
        expect(plugin.status, folder).to.equal('failed')
        expect(plugin.error, folder).to.match(/"(\.git\/)?data" is a symlink to outside the plugin folder/)
      }

      // Links in the folder are fine, like the ones npm makes
      await Database.pluginModel.destroy({ where: {} })
      await fs.rm(dir, { recursive: true, force: true })
      await fs.mkdir(Path.join(dir, 'real'), { recursive: true })
      await fs.writeFile(Path.join(dir, 'real', 'secret.txt'), 'own file')
      await symlinkFolder(Path.join(dir, 'real'), Path.join(dir, 'data'))
      expect(await run(await startPlugin(readSecret('data')))).to.deep.include({ success: true, message: 'own file' })
    } finally {
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  describe('without the permission model, as in a single-file executable', () => {
    beforeEach(() => {
      sinon.stub(PluginManager, 'getPermissionFlag').returns(null)
    })

    it('should not run a plugin that should be isolated', async () => {
      const plugin = await startPlugin(`return { message: String(process.pid) }`)
      expect(plugin.status).to.equal('failed')
      expect(plugin.error).to.match(/cannot isolate plugins/)
      expect(plugin.process).to.be.null
      const error = await PluginManager.enablePlugin(PLUGIN_ID, { hash: plugin.hash }).catch((e) => e)
      expect(error.status).to.equal(400)
      expect(error.message).to.match(/ALLOW_UNSANDBOXED_PLUGINS=1/)
    })

    it('should run it when the server owner allows that', async () => {
      const plugin = await startPlugin(`return { message: String(process.pid) }`, {}, { allowUnsandboxed: true })
      expect(plugin.status).to.equal('running')
      expect(await run(plugin)).to.deep.include({ success: true, message: String(plugin.process.pid) })
    })

    it('should run plugins with full access, which are not isolated anywhere', async () => {
      const plugin = await startPlugin(`return { message: 'in the server' }`, { permissions: { fullAccess: true } })
      expect(plugin.status).to.equal('running')
      expect(await run(plugin)).to.deep.include({ success: true, message: 'in the server' })
    })
  })

  it('should run a limited number of API calls of a plugin at once, and answer all of them', async () => {
    const plugin = await startPlugin(
      `
      const items = await Promise.all(Array.from({ length: 3000 }, (_, i) => context.libraryItems.get('li' + i)))
      return { message: String(new Set(items.map((item) => item.id)).size) }`,
      { permissions: { libraryItems: true } },
      { pingIntervalMs: 20, unresponsiveTimeoutMs: 200 }
    )
    let running = 0
    let mostRunning = 0
    sinon.stub(Database.libraryItemModel, 'getExpandedById').callsFake(async (id) => {
      mostRunning = Math.max(mostRunning, ++running)
      // Longer than unresponsiveTimeoutMs in all: a plugin that waits for the server is not stuck
      await new Promise((resolve) => setTimeout(resolve, 100))
      running--
      return { toOldJSONExpanded: () => ({ id }) }
    })
    expect(await run(plugin)).to.deep.include({ success: true, message: '3000' })
    // The server stops reading at the limit, but handles the messages it had read by then
    expect(mostRunning).to.be.within(MAX_RUNNING_API_CALLS, 1500)
    expect(plugin.status).to.equal('running')
  })
})
