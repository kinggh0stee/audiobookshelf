const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')
const { createWriteStream } = require('fs')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const archiver = require('../../../server/libs/archiver')
const fsExtra = require('../../../server/libs/fsExtra')
const BackupManager = require('../../../server/managers/BackupManager')
const CacheManager = require('../../../server/managers/CacheManager')
const PluginManager = require('../../../server/managers/PluginManager')
const { hashPluginFolder } = require('../../../server/utils/pluginFiles')

const PLUGIN_ID = '1f0a6f0e-3d0b-4a53-9d3c-5b7f0c8f2a11'

describe('BackupManager with plugins', () => {
  let root
  let backupPath
  let previousPaths
  /** @type {string[]} what happened, in order */
  let events

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-backup-plugins-test-')))
    previousPaths = [global.ConfigPath, global.MetadataPath]
    global.ConfigPath = Path.join(root, 'config')
    global.MetadataPath = Path.join(root, 'metadata')
    global.ServerSettings = {}
    await fs.mkdir(global.ConfigPath)
    await fs.writeFile(Path.join(global.ConfigPath, 'absdatabase.sqlite'), 'before')

    backupPath = Path.join(root, 'backup.audiobookshelf')
    await new Promise((resolve, reject) => {
      const archive = archiver('zip')
      const output = createWriteStream(backupPath)
      output.on('close', resolve)
      archive.on('error', reject)
      archive.pipe(output)
      archive.append('from the backup', { name: 'absdatabase.sqlite' })
      archive.append('image', { name: 'metadata-items/a.jpg' })
      archive.append('image', { name: 'metadata-authors/a.jpg' })
      archive.finalize()
    })

    // The database itself is not replaced here, only its file
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    for (const level of ['info', 'debug', 'warn', 'error']) sinon.stub(Logger, level)
    sinon.stub(CacheManager, 'purgeAll').resolves()

    events = []
    global.backupTestEvents = events
    sinon.stub(Database, 'disconnect').callsFake(async () => events.push('disconnect'))
    sinon.stub(Database, 'reconnect').callsFake(async () => events.push('reconnect'))

    const pluginPath = Path.join(global.MetadataPath, 'plugins', 'example')
    await fs.mkdir(pluginPath, { recursive: true })
    await fs.writeFile(Path.join(pluginPath, 'manifest.json'), JSON.stringify({ id: PLUGIN_ID, name: 'example', version: '1.0.0', apiVersion: 1, permissions: { fullAccess: true } }))
    await fs.writeFile(Path.join(pluginPath, 'index.js'), `module.exports.init = () => global.backupTestEvents.push('start')\nmodule.exports.shutdown = () => global.backupTestEvents.push('stop')`)
    await Database.pluginModel.create({ id: PLUGIN_ID, name: 'example', version: '1.0.0', approvedHash: await hashPluginFolder(pluginPath), isEnabled: true })
  })

  afterEach(async () => {
    await PluginManager.init({ enabled: false })
    sinon.restore()
    delete global.backupTestEvents
    ;[global.ConfigPath, global.MetadataPath] = previousPaths
    await fs.rm(root, { recursive: true, force: true })
    await Database.sequelize.close()
  })

  async function applyBackup() {
    const res = { statusCode: 200, status: (code) => ((res.statusCode = code), res), send: () => events.push(`answer ${res.statusCode}`), sendStatus: (code) => events.push(`answer ${code}`) }
    await new BackupManager().requestApplyBackup({ reset: async () => {} }, { fullPath: backupPath }, res)
  }

  it('should stop plugins before the database is replaced, and answer before they start again', async () => {
    await PluginManager.init({ enabled: true, devPluginsPath: null })
    await applyBackup()
    expect(events).to.deep.equal(['start', 'stop', 'disconnect', 'reconnect', 'answer 200', 'start'])
    expect(await fs.readFile(Path.join(global.ConfigPath, 'absdatabase.sqlite'), 'utf8')).to.equal('from the backup')
    expect(PluginManager.getPlugin(PLUGIN_ID).status).to.equal('running')
  })

  it('should start plugins again when the restore fails', async () => {
    await PluginManager.init({ enabled: true, devPluginsPath: null })
    const remove = fsExtra.remove
    sinon.stub(fsExtra, 'remove').callsFake((path) => (path.endsWith('absdatabase.sqlite') ? Promise.reject(new Error('EBUSY')) : remove(path)))
    await applyBackup()
    expect(events).to.deep.equal(['start', 'stop', 'disconnect', 'reconnect', 'answer 500', 'start'])
    expect(PluginManager.getPlugin(PLUGIN_ID).status).to.equal('running')
  })

  it('should restore backups while plugins are off', async () => {
    await PluginManager.init({ enabled: false })
    await applyBackup()
    expect(events).to.deep.equal(['disconnect', 'reconnect', 'answer 200'])
  })
})
