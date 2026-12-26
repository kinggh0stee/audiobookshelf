const { expect } = require('chai')
const crypto = require('crypto')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')
const { execFile } = require('child_process')

const { hashPluginFolderWithContent } = require('../../../server/utils/pluginFiles')
const { normalizePublicKey, getKeyId, signRelease, verifyPluginSignature, getSignatureRefusal, SIGNATURE_FILENAME } = require('../../../server/utils/pluginSignature')
const { symlinkFile } = require('../symlinkTestUtils')

const SIGN_TOOL_PATH = Path.resolve(process.cwd(), 'docs/plugins/sign-plugin.js')
const signTool = require(SIGN_TOOL_PATH)

const PLUGIN_ID = '6f1d3a0e-2f6c-4b9a-9d1e-0c5a6b7c8d9e'

/** @returns {{ privateKey: crypto.KeyObject, publicKey: string }} */
function makeKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  return { privateKey, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64') }
}

describe('pluginSignature', () => {
  let dir = null

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-signature-')))
    await fs.writeFile(Path.join(dir, 'manifest.json'), JSON.stringify({ id: PLUGIN_ID, name: 'Signed', version: '1.2.0' }))
    await fs.writeFile(Path.join(dir, 'index.js'), 'module.exports = {}\n')
    await fs.mkdir(Path.join(dir, 'lib'))
    await fs.writeFile(Path.join(dir, 'lib', 'util.js'), 'module.exports = 1\n')
  })

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true })
  })

  /** Sign the folder with the server's signRelease */
  async function sign(privateKey, { id = PLUGIN_ID, version = '1.2.0' } = {}) {
    const { contentHash } = await hashPluginFolderWithContent(dir)
    await fs.writeFile(Path.join(dir, SIGNATURE_FILENAME), JSON.stringify(signRelease({ id, version, contentHash }, privateKey)))
  }

  async function verify() {
    return verifyPluginSignature(dir, { id: PLUGIN_ID, version: '1.2.0', ...(await hashPluginFolderWithContent(dir)) })
  }

  describe('keys', () => {
    it('should accept base64 Ed25519 public keys only', () => {
      const { publicKey } = makeKey()
      expect(normalizePublicKey(publicKey)).to.equal(publicKey)
      expect(normalizePublicKey(` ${publicKey}\n`)).to.equal(publicKey)
      expect(normalizePublicKey(Buffer.alloc(31).toString('base64'))).to.be.null
      expect(normalizePublicKey('not base64!')).to.be.null
      expect(normalizePublicKey(null)).to.be.null
    })

    it('should give a short key id in groups of 4 hex digits', () => {
      const { publicKey } = makeKey()
      expect(getKeyId(publicKey)).to.match(/^[0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4} [0-9a-f]{4}$/)
      expect(getKeyId(publicKey)).to.equal(signTool.getKeyId(publicKey))
    })
  })

  describe('verifyPluginSignature', () => {
    it('should report a plugin without signature.json as unsigned', async () => {
      expect(await verify()).to.deep.equal({ status: 'unsigned', publicKey: null, keyId: null, error: null })
    })

    it('should accept a valid signature, and leave signature.json out of the signed hash', async () => {
      const before = await hashPluginFolderWithContent(dir)
      const { privateKey, publicKey } = makeKey()
      await sign(privateKey)
      const after = await hashPluginFolderWithContent(dir)
      expect(after.contentHash).to.equal(before.contentHash)
      expect(after.hash).to.not.equal(before.hash)
      expect(after.hasSignatureFile).to.be.true
      expect(await verify()).to.deep.equal({ status: 'valid', publicKey, keyId: getKeyId(publicKey), error: null })
    })

    it('should refuse a signature after a file changed, or for another id or version', async () => {
      const { privateKey, publicKey } = makeKey()
      await sign(privateKey)
      await fs.writeFile(Path.join(dir, 'lib', 'util.js'), 'module.exports = 2\n')
      let result = await verify()
      expect(result.status).to.equal('invalid')
      expect(result.publicKey).to.equal(publicKey)
      expect(result.error).to.match(/does not match/)

      await fs.writeFile(Path.join(dir, 'lib', 'util.js'), 'module.exports = 1\n')
      expect((await verify()).status).to.equal('valid')
      await fs.writeFile(Path.join(dir, 'lib', 'extra.js'), '')
      expect((await verify()).status).to.equal('invalid')
      await fs.rm(Path.join(dir, 'lib', 'extra.js'))

      await sign(privateKey, { version: '1.3.0' })
      expect((await verify()).status).to.equal('invalid')
      await sign(privateKey, { id: 'aaaaaaaa-2f6c-4b9a-9d1e-0c5a6b7c8d9e' })
      expect((await verify()).status).to.equal('invalid')
    })

    it('should report a broken signature.json as invalid', async () => {
      const { publicKey } = makeKey()
      const cases = [
        ['{', /cannot be read/],
        ['[]', /JSON object/],
        [JSON.stringify({ version: 2, publicKey, signature: 'AA==' }), /unknown "version"/],
        [JSON.stringify({ version: 1, publicKey: 'abc', signature: 'AA==' }), /"publicKey"/],
        [JSON.stringify({ version: 1, publicKey, signature: 'AA==' }), /"signature"/],
        [JSON.stringify({ version: 1, publicKey, signature: Buffer.alloc(64).toString('base64') }), /does not match/]
      ]
      for (const [contents, error] of cases) {
        await fs.writeFile(Path.join(dir, SIGNATURE_FILENAME), contents)
        const result = await verify()
        expect(result.status, contents).to.equal('invalid')
        expect(result.error, contents).to.match(error)
      }
    })
  })

  describe('getSignatureRefusal', () => {
    const keyA = makeKey().publicKey
    const keyB = makeKey().publicKey
    const unsigned = { status: 'unsigned', publicKey: null, keyId: null, error: null }
    const signedA = { status: 'valid', publicKey: keyA, keyId: getKeyId(keyA), error: null }
    const signedB = { status: 'valid', publicKey: keyB, keyId: getKeyId(keyB), error: null }
    const invalid = { status: 'invalid', publicKey: keyA, keyId: getKeyId(keyA), error: 'bad' }

    it('should accept unsigned and signed plugins when nothing is required', () => {
      expect(getSignatureRefusal(unsigned)).to.be.null
      expect(getSignatureRefusal(signedA)).to.be.null
    })

    it('should always refuse an invalid signature', () => {
      expect(getSignatureRefusal(invalid)).to.match(/not valid: bad/)
    })

    it('should refuse unsigned plugins when signatures are required', () => {
      expect(getSignatureRefusal(unsigned, { requireSignatures: true })).to.match(/must be signed/)
    })

    it('should only accept trusted keys and the key of the installed version when signatures are required', () => {
      // Anyone can make a key, so being signed is not enough
      expect(getSignatureRefusal(signedA, { requireSignatures: true })).to.match(new RegExp(`signed with key ${getKeyId(keyA)}, which is not trusted`))
      expect(getSignatureRefusal(signedA, { requireSignatures: true, trustedKeys: [keyB] })).to.match(/not trusted/)
      expect(getSignatureRefusal(signedA, { requireSignatures: true, expectedKey: keyA })).to.match(/not trusted/)
      expect(getSignatureRefusal(signedA, { requireSignatures: true, trustedKeys: [keyB, keyA] })).to.be.null
      expect(getSignatureRefusal(signedA, { requireSignatures: true, pinnedKey: keyA })).to.be.null
    })

    it('should keep a plugin signed with the key of the installed version, or a trusted key', () => {
      expect(getSignatureRefusal(signedA, { pinnedKey: keyA })).to.be.null
      expect(getSignatureRefusal(unsigned, { pinnedKey: keyA })).to.match(/this version is not signed/)
      expect(getSignatureRefusal(signedB, { pinnedKey: keyA })).to.match(new RegExp(`signed with key ${getKeyId(keyB)}`))
      expect(getSignatureRefusal(signedB, { pinnedKey: keyA, trustedKeys: [keyB] })).to.be.null
    })

    it('should refuse a release that is not signed with the key the repository lists', () => {
      expect(getSignatureRefusal(signedA, { expectedKey: keyA })).to.be.null
      expect(getSignatureRefusal(unsigned, { expectedKey: keyA })).to.match(/not signed/)
      expect(getSignatureRefusal(signedB, { expectedKey: keyA })).to.match(/repository lists key/)
      // A trusted key does not replace the key the repository lists
      expect(getSignatureRefusal(signedB, { expectedKey: keyA, trustedKeys: [keyB] })).to.match(/repository lists key/)
    })
  })

  describe('sign-plugin.js', () => {
    it('should hash a plugin folder as the server does', async () => {
      await fs.mkdir(Path.join(dir, '.git'))
      await fs.writeFile(Path.join(dir, '.git', 'HEAD'), 'ref')
      await fs.mkdir(Path.join(dir, 'a b'))
      await fs.writeFile(Path.join(dir, 'a b', 'Z.txt'), 'z')
      await fs.writeFile(Path.join(dir, 'B.js'), 'b')
      await fs.writeFile(Path.join(dir, SIGNATURE_FILENAME), '{}')
      await fs.writeFile(Path.join(dir, 'lib', SIGNATURE_FILENAME), 'signed like any other file below the top')
      expect(signTool.hashPluginContent(dir)).to.equal((await hashPluginFolderWithContent(dir)).contentHash)
    })

    it('should follow symlinks as the server does', async function () {
      if (!(await symlinkFile(Path.join(dir, 'lib', 'util.js'), Path.join(dir, 'linked.js')))) this.skip()
      expect(signTool.hashPluginContent(dir)).to.equal((await hashPluginFolderWithContent(dir)).contentHash)
    })

    it('should create a key and sign a plugin that the server accepts', async function () {
      this.timeout(30000)
      const keyDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-key-'))
      try {
        const keyPath = Path.join(keyDir, 'key.pem')
        const run = (args) => new Promise((resolve) => execFile(process.execPath, [SIGN_TOOL_PATH, ...args], (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })))

        const keygen = await run(['keygen', '--out', keyPath])
        expect(keygen.code, keygen.stderr).to.equal(0)
        // Windows has no file modes: the key file gets the permissions of its folder
        if (process.platform !== 'win32') expect((await fs.stat(keyPath)).mode & 0o077).to.equal(0)
        const publicKey = keygen.stdout.match(/Public key: (\S+)/)[1]
        expect(normalizePublicKey(publicKey)).to.equal(publicKey)
        expect((await run(['keygen', '--out', keyPath])).stderr).to.match(/already exists/)

        const signed = await run(['sign', dir, '--key', keyPath])
        expect(signed.code, signed.stderr).to.equal(0)
        expect(await verify()).to.deep.include({ status: 'valid', publicKey })

        expect((await run(['verify', dir, '--public-key', publicKey])).code).to.equal(0)
        expect((await run(['verify', dir, '--public-key', makeKey().publicKey])).code).to.equal(1)
        await fs.writeFile(Path.join(dir, 'index.js'), 'changed')
        const changed = await run(['verify', dir])
        expect(changed.code).to.equal(1)
        expect(changed.stdout).to.match(/does not match/)
        expect((await verify()).status).to.equal('invalid')
      } finally {
        await fs.rm(keyDir, { recursive: true, force: true })
      }
    })
  })
})
