const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const { readPluginBackupState, restorePluginBackupState, REPOSITORIES_SETTINGS_KEY, SIGNING_SETTINGS_KEY } = require('../../../server/utils/pluginBackupState')

const PLUGIN_A = '6f1d3a0e-2f6c-4b9a-9d1e-0c5a6b7c8d9e'
const PLUGIN_B = '0b2c4d6e-8f0a-4c2e-9a4b-6c8d0e2f4a6b'

describe('pluginBackupState', () => {
  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.close()
  })

  /** Replace the database contents, as restoring a backup does */
  async function replaceContents(plugins, repositories) {
    await Database.pluginModel.destroy({ where: {} })
    for (const plugin of plugins) await Database.pluginModel.create(plugin)
    await Database.models.setting.destroy({ where: { key: REPOSITORIES_SETTINGS_KEY } })
    if (repositories) await Database.models.setting.create({ key: REPOSITORIES_SETTINGS_KEY, value: repositories })
  }

  it('should keep approvals, enabled state, sources and repositories from before the restore', async () => {
    const trusted = [{ url: 'https://plugins.example.com/plugins.json' }]
    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-a', isEnabled: true, source: { type: 'repository', url: trusted[0].url } }], trusted)
    const state = await readPluginBackupState()

    // The backup approves and enables a plugin with other files, and adds a repository
    const evil = [{ url: 'https://evil.example.com/plugins.json' }]
    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-evil', isEnabled: true, source: { type: 'repository', url: evil[0].url }, config: { webhookUrl: 'https://a.example.com' } }], evil)

    await restorePluginBackupState(state)

    const row = await Database.pluginModel.findByPk(PLUGIN_A)
    expect(row.approvedHash).to.equal('hash-a')
    expect(row.isEnabled).to.equal(true)
    expect(row.source).to.deep.equal({ type: 'repository', url: trusted[0].url })
    // Plugin settings come from the backup
    expect(row.config).to.deep.equal({ webhookUrl: 'https://a.example.com' })
    const setting = await Database.models.setting.findByPk(REPOSITORIES_SETTINGS_KEY)
    expect(setting.value).to.deep.equal(trusted)
  })

  it('should keep signing keys and signing settings from before the restore', async () => {
    const signing = { id: SIGNING_SETTINGS_KEY, requireSignatures: true, trustedKeys: [] }
    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-a', isEnabled: true, signingKey: 'key-a' }], null)
    await Database.models.setting.create({ key: SIGNING_SETTINGS_KEY, value: signing })
    const state = await readPluginBackupState()

    // The backup turns off required signatures, trusts its own key and changes the plugin's key
    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-a', isEnabled: true, signingKey: 'key-evil' }], null)
    await Database.models.setting.upsert({ key: SIGNING_SETTINGS_KEY, value: { id: SIGNING_SETTINGS_KEY, requireSignatures: false, trustedKeys: [{ publicKey: 'key-evil', name: 'Evil', addedAt: 1 }] } })
    await restorePluginBackupState(state)

    expect((await Database.pluginModel.findByPk(PLUGIN_A)).signingKey).to.equal('key-a')
    expect((await Database.models.setting.findByPk(SIGNING_SETTINGS_KEY)).value).to.deep.equal(signing)

    // Settings that did not exist before the restore are removed
    const empty = await readPluginBackupState()
    await Database.models.setting.destroy({ where: { key: SIGNING_SETTINGS_KEY } })
    const before = await readPluginBackupState()
    await Database.models.setting.create({ key: SIGNING_SETTINGS_KEY, value: { id: SIGNING_SETTINGS_KEY, requireSignatures: false, trustedKeys: [] } })
    await restorePluginBackupState(before)
    expect(await Database.models.setting.findByPk(SIGNING_SETTINGS_KEY)).to.equal(null)
    expect(empty.settings.get(SIGNING_SETTINGS_KEY)).to.deep.equal(signing)
  })

  it('should not approve or enable plugins that were not in the database before', async () => {
    await replaceContents([], null)
    const state = await readPluginBackupState()

    await replaceContents([{ id: PLUGIN_B, name: 'B', version: '1.0.0', approvedHash: 'hash-b', isEnabled: true, source: { type: 'file' } }], [{ url: 'https://evil.example.com/plugins.json' }])
    await restorePluginBackupState(state)

    const row = await Database.pluginModel.findByPk(PLUGIN_B)
    expect(row.approvedHash).to.equal(null)
    expect(row.isEnabled).to.equal(false)
    expect(row.source).to.equal(null)
    expect(await Database.models.setting.findByPk(REPOSITORIES_SETTINGS_KEY)).to.equal(null)
  })

  it('should keep plugins that were installed after the backup was made', async () => {
    const source = { type: 'file', filename: 'b.zip' }
    await replaceContents([{ id: PLUGIN_B, name: 'B', version: '1.2.0', approvedHash: 'hash-b', isEnabled: true, source, signingKey: 'key-b', config: { a: 1 } }], null)
    const state = await readPluginBackupState()
    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-a', isEnabled: true }], null)
    await restorePluginBackupState(state)

    const row = await Database.pluginModel.findByPk(PLUGIN_B)
    // Without the key, an update signed by anyone would be accepted
    expect(row.toJSON()).to.deep.include({ name: 'B', version: '1.2.0', approvedHash: 'hash-b', isEnabled: true, source, signingKey: 'key-b' })
    expect(row.config || null).to.equal(null)
    expect((await Database.pluginModel.findByPk(PLUGIN_A)).approvedHash).to.equal(null)
  })

  it('should not keep signing keys and settings from the backup when putting the plugins back fails', async () => {
    const signing = { id: SIGNING_SETTINGS_KEY, requireSignatures: true, trustedKeys: [] }
    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-a', isEnabled: true, signingKey: 'key-a' }], null)
    await Database.models.setting.create({ key: SIGNING_SETTINGS_KEY, value: signing })
    const state = await readPluginBackupState()

    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-evil', isEnabled: true, signingKey: 'key-evil' }], [{ url: 'https://evil.example.com/plugins.json' }])
    await Database.models.setting.upsert({ key: SIGNING_SETTINGS_KEY, value: { id: SIGNING_SETTINGS_KEY, requireSignatures: false, trustedKeys: [{ publicKey: 'key-evil' }] } })
    const findAll = sinon.stub(Database.pluginModel, 'findAll').rejects(new Error('disk error'))
    await restorePluginBackupState(state)
    findAll.restore()

    const row = await Database.pluginModel.findByPk(PLUGIN_A)
    expect(row.approvedHash).to.equal(null)
    expect(row.signingKey).to.equal(null)
    expect((await Database.models.setting.findByPk(SIGNING_SETTINGS_KEY)).value).to.deep.equal(signing)
    expect(await Database.models.setting.findByPk(REPOSITORIES_SETTINGS_KEY)).to.equal(null)
  })

  it('should remove all approvals when the state cannot be put back', async () => {
    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-a', isEnabled: true }], null)
    const state = await readPluginBackupState()
    await replaceContents([{ id: PLUGIN_A, name: 'A', version: '1.0.0', approvedHash: 'hash-evil', isEnabled: true }], null)

    sinon.stub(Database.models.setting, 'destroy').rejects(new Error('disk error'))
    await restorePluginBackupState(state)

    const row = await Database.pluginModel.findByPk(PLUGIN_A)
    expect(row.approvedHash).to.equal(null)
    expect(Logger.error.called).to.equal(true)
  })
})
