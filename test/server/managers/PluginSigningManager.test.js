const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const crypto = require('crypto')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const PluginSigningManager = require('../../../server/managers/PluginSigningManager')
const { getKeyId } = require('../../../server/utils/pluginSignature')

const makePublicKey = () => crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64')

describe('PluginSigningManager', () => {
  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    sinon.stub(Logger, 'info')
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.close()
  })

  it('should not require signatures or trust any key by default', async () => {
    expect(await PluginSigningManager.toJSON()).to.deep.equal({ requireSignatures: false, trustedKeys: [] })
  })

  it('should turn required signatures on and off', async () => {
    await PluginSigningManager.setRequireSignatures(true)
    expect((await PluginSigningManager.getSettings()).requireSignatures).to.be.true
    await PluginSigningManager.setRequireSignatures(false)
    expect((await PluginSigningManager.getSettings()).requireSignatures).to.be.false
    expect((await PluginSigningManager.setRequireSignatures('yes').catch((e) => e)).status).to.equal(400)
  })

  it('should add and remove trusted keys', async () => {
    const publicKey = makePublicKey()
    await PluginSigningManager.addTrustedKey({ publicKey: ` ${publicKey} `, name: '  Plugin Author ' })
    const { trustedKeys } = await PluginSigningManager.toJSON()
    expect(trustedKeys).to.have.length(1)
    expect(trustedKeys[0]).to.deep.include({ publicKey, keyId: getKeyId(publicKey), name: 'Plugin Author' })

    expect((await PluginSigningManager.addTrustedKey({ publicKey, name: 'Again' }).catch((e) => e)).status).to.equal(409)
    expect((await PluginSigningManager.removeTrustedKey('0000 0000 0000 0000').catch((e) => e)).status).to.equal(404)
    await PluginSigningManager.removeTrustedKey(getKeyId(publicKey).replace(/ /g, ''))
    expect((await PluginSigningManager.toJSON()).trustedKeys).to.deep.equal([])
  })

  it('should refuse keys that are not Ed25519 public keys, and keys without a name', async () => {
    for (const input of [{ publicKey: 'abc', name: 'x' }, { publicKey: Buffer.alloc(16).toString('base64'), name: 'x' }, { publicKey: makePublicKey(), name: '' }, { publicKey: makePublicKey(), name: 'x'.repeat(101) }, {}]) {
      const error = await PluginSigningManager.addTrustedKey(input).catch((e) => e)
      expect(error.status, JSON.stringify(input)).to.equal(400)
    }
    expect((await PluginSigningManager.toJSON()).trustedKeys).to.deep.equal([])
  })

  it('should keep the settings of concurrent changes', async () => {
    const keys = [makePublicKey(), makePublicKey(), makePublicKey()]
    await Promise.all([...keys.map((publicKey, i) => PluginSigningManager.addTrustedKey({ publicKey, name: `Key ${i}` })), PluginSigningManager.setRequireSignatures(true)])
    const settings = await PluginSigningManager.getSettings()
    expect(settings.requireSignatures).to.be.true
    expect(settings.trustedKeys.map((key) => key.publicKey)).to.have.members(keys)
  })
})
