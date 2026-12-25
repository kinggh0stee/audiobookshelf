const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const http = require('http')
const crypto = require('crypto')
const Path = require('path')
const fs = require('fs/promises')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const archiver = require('../../../server/libs/archiver')
const PluginManager = require('../../../server/managers/PluginManager')
const PluginRepositoryManager = require('../../../server/managers/PluginRepositoryManager')
const PluginInstallManager = require('../../../server/managers/PluginInstallManager')
const PluginSigningManager = require('../../../server/managers/PluginSigningManager')
const { getKeyId } = require('../../../server/utils/pluginSignature')
const { makeSigningKey, signFiles } = require('./pluginSigningTestUtils')
const { validateDownloadUrl, cleanFilename, MAX_STAGED } = PluginInstallManager

const PLUGIN_ID = '4b8f6a2e-6c1d-4f5e-9b3a-2d7c8e9f0a1b'

// The plugin runs in its own process, so it counts its starts in its storage
const PLUGIN_INDEX_JS = `
module.exports.init = async (context) => {
  await context.storage.set('inits', (context.storage.get('inits') || 0) + 1)
}
`

/**
 * @param {Object<string, string>} files name -> content
 * @returns {Promise<Buffer>}
 */
function createZip(files) {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip')
    const chunks = []
    archive.on('data', (chunk) => chunks.push(chunk))
    archive.on('end', () => resolve(Buffer.concat(chunks)))
    archive.on('error', reject)
    for (const [name, content] of Object.entries(files)) {
      archive.append(content, { name })
    }
    archive.finalize()
  })
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')

function pluginManifest(overrides = {}) {
  return {
    id: PLUGIN_ID,
    name: 'Zip plugin',
    version: '1.0.0',
    apiVersion: 1,
    ...overrides
  }
}

const pluginFiles = (manifestOverrides = {}, folder = '') => ({
  [`${folder}manifest.json`]: JSON.stringify(pluginManifest(manifestOverrides)),
  [`${folder}index.js`]: PLUGIN_INDEX_JS
})

describe('PluginInstallManager', () => {
  describe('validateDownloadUrl', () => {
    it('should accept http(s) links without credentials and drop the fragment', () => {
      expect(validateDownloadUrl(' https://example.com/plugin.zip#x ')).to.deep.equal({ url: 'https://example.com/plugin.zip' })
      expect(validateDownloadUrl('http://192.168.1.5:8080/p.zip?v=1')).to.deep.equal({ url: 'http://192.168.1.5:8080/p.zip?v=1' })
    })

    it('should refuse other links', () => {
      expect(validateDownloadUrl('')).to.have.property('error')
      expect(validateDownloadUrl(null)).to.have.property('error')
      expect(validateDownloadUrl({ url: 'https://example.com' })).to.have.property('error')
      expect(validateDownloadUrl('not a url')).to.deep.equal({ error: 'The link is not a valid URL' })
      expect(validateDownloadUrl('file:///etc/passwd')).to.deep.equal({ error: 'The link must start with http:// or https://' })
      expect(validateDownloadUrl('ftp://example.com/p.zip')).to.deep.equal({ error: 'The link must start with http:// or https://' })
      expect(validateDownloadUrl('https://user:pass@example.com/p.zip')).to.deep.equal({ error: 'The link cannot contain a username or password' })
    })
  })

  describe('cleanFilename', () => {
    it('should keep only the file name', () => {
      expect(cleanFilename('plugin.zip')).to.equal('plugin.zip')
      expect(cleanFilename('../../etc/plugin.zip')).to.equal('plugin.zip')
      expect(cleanFilename('C:\\Users\\me\\plugin.zip')).to.equal('plugin.zip')
      expect(cleanFilename('')).to.equal('plugin.zip')
      expect(cleanFilename(undefined)).to.equal('plugin.zip')
      expect(cleanFilename('a'.repeat(300))).to.have.length(255)
    })
  })

  describe('staging and installing', function () {
    this.timeout(20000)

    /** @type {http.Server} */
    let server
    let baseUrl
    /** @type {Object<string, { status?: number, body: Buffer|string }>} */
    let routes
    let pluginsPath
    let uploadPath

    async function serveZip(path, files) {
      const zip = await createZip(files)
      routes[path] = { body: zip }
      return { url: `${baseUrl}${path}`, sha256: sha256(zip) }
    }

    /** Write a zip the way the upload parser does */
    async function uploadZip(files, name = 'zip-plugin.zip') {
      const zip = await createZip(files)
      const tempFilePath = Path.join(uploadPath, `tmp-${Math.random().toString(36).slice(2)}`)
      await fs.writeFile(tempFilePath, zip)
      return { file: { tempFilePath, name, size: zip.length, truncated: false }, sha256: sha256(zip) }
    }

    const countInits = async () => (await Database.pluginModel.findByPk(PLUGIN_ID))?.extraData?.inits || 0
    const readPluginsFolder = async () => (await fs.readdir(pluginsPath)).filter((name) => name !== '.data')
    const exists = (path) =>
      fs.access(path).then(
        () => true,
        () => false
      )

    beforeEach(async () => {
      global.ServerSettings = {}
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()

      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'debug')
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')

      routes = {}
      server = http.createServer((req, res) => {
        const route = routes[req.url]
        if (!route) {
          res.writeHead(404)
          return res.end('not found')
        }
        res.writeHead(route.status || 200, { 'Content-Type': 'application/zip' })
        res.end(route.body)
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      baseUrl = `http://127.0.0.1:${server.address().port}`

      pluginsPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-install-test-'))
      uploadPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-upload-test-'))
      await PluginManager.init({ pluginsPath, enabled: true, devPluginsPath: null })
    })

    afterEach(async () => {
      await PluginInstallManager.discardAll()
      PluginInstallManager.maxAgeMs = 30 * 60 * 1000
      await PluginManager.init({ enabled: false })
      PluginRepositoryManager.downloadMaxBytes = 100 * 1024 * 1024
      sinon.restore()
      await new Promise((resolve) => server.close(resolve))
      await fs.rm(pluginsPath, { recursive: true, force: true })
      await fs.rm(uploadPath, { recursive: true, force: true })
      await Database.sequelize.close()
    })

    it('should download and stage a plugin from a link without running it', async () => {
      const zip = await serveZip('/plugin.zip', pluginFiles({ description: 'Does things', permissions: { network: ['api.example.com'] } }, 'zip-plugin-1.0.0/'))
      const staged = await PluginInstallManager.stageFromUrl(`${zip.url}#frag`)

      const json = PluginInstallManager.toStagedJSON(staged)
      expect(json).to.include({ pluginId: PLUGIN_ID, name: 'Zip plugin', version: '1.0.0', description: 'Does things', apiVersion: 1, isInsecure: true, sha256: zip.sha256, installed: null })
      expect(json.origin).to.deep.equal({ type: 'url', url: zip.url })
      expect(json.permissions).to.deep.equal({ network: ['api.example.com'], events: [], libraryItems: false, users: false, fullAccess: false, htmlPages: false })
      expect(json.expiresAt).to.equal(staged.createdAt + 30 * 60 * 1000)

      // Only the staged folder is in the plugins folder, and nothing was installed or started
      const folders = await readPluginsFolder()
      expect(folders).to.have.length(1)
      expect(folders[0]).to.match(/^\.install-/)
      expect(PluginManager.getPlugin(PLUGIN_ID)).to.not.be.ok
      expect(await Database.pluginModel.count()).to.equal(0)
    })

    it('should not mark https links as insecure', async () => {
      const staged = { id: 'x', manifest: pluginManifest({ permissions: {} }), origin: { type: 'url', url: 'https://example.com/p.zip' }, sha256: 'a', createdAt: 0 }
      expect(PluginInstallManager.toStagedJSON(staged).isInsecure).to.be.false
    })

    it('should explain links that fail to download', async () => {
      const error = await PluginInstallManager.stageFromUrl(`${baseUrl}/missing.zip`).catch((e) => e)
      expect(error).to.be.instanceOf(PluginManager.PluginError)
      expect(error.status).to.equal(400)
      expect(error.message).to.match(/404/)
      expect(await readPluginsFolder()).to.deep.equal([])
    })

    it('should refuse links that are not http(s)', async () => {
      const error = await PluginInstallManager.stageFromUrl('file:///etc/passwd').catch((e) => e)
      expect(error.message).to.equal('The link must start with http:// or https://')
    })

    it('should refuse zips that are not plugins and leave nothing behind', async () => {
      routes['/not-a-zip.zip'] = { body: 'hello' }
      const notZip = await PluginInstallManager.stageFromUrl(`${baseUrl}/not-a-zip.zip`).catch((e) => e)
      expect(notZip).to.be.instanceOf(PluginManager.PluginError)

      const noManifest = await serveZip('/no-manifest.zip', { 'index.js': PLUGIN_INDEX_JS })
      expect((await PluginInstallManager.stageFromUrl(noManifest.url).catch((e) => e)).message).to.match(/manifest\.json/)

      const noIndex = await serveZip('/no-index.zip', { 'manifest.json': JSON.stringify(pluginManifest()) })
      expect((await PluginInstallManager.stageFromUrl(noIndex.url).catch((e) => e)).message).to.equal('index.js not found')

      const badManifest = await serveZip('/bad.zip', pluginFiles({ id: 'not-a-uuid' }))
      expect(await PluginInstallManager.stageFromUrl(badManifest.url).catch((e) => e)).to.be.instanceOf(PluginManager.PluginError)

      const incompatible = await serveZip('/incompatible.zip', pluginFiles({ apiVersion: 99 }))
      expect(await PluginInstallManager.stageFromUrl(incompatible.url).catch((e) => e)).to.be.instanceOf(PluginManager.PluginError)

      expect(await readPluginsFolder()).to.deep.equal([])
      expect(PluginInstallManager.staged.size).to.equal(0)
    })

    it('should refuse zips with files outside the folder', async () => {
      // archiver cleans up "../" in names, so write "AA/" and patch the bytes
      const zip = await createZip({ ...pluginFiles(), 'AA/evil.js': 'boom' })
      routes['/evil.zip'] = { body: Buffer.from(zip.toString('latin1').split('AA/evil.js').join('../evil.js'), 'latin1') }
      const error = await PluginInstallManager.stageFromUrl(`${baseUrl}/evil.zip`).catch((e) => e)
      expect(error).to.be.instanceOf(PluginManager.PluginError)
      expect(error.message).to.match(/Malicious entry/)
      expect(await exists(Path.join(Path.dirname(pluginsPath), 'evil.js'))).to.be.false
      expect(await readPluginsFolder()).to.deep.equal([])
    })

    it('should refuse a plugin whose id is a development plugin', async () => {
      sinon.stub(PluginManager, 'getPlugin').returns({ isDev: true })
      const zip = await serveZip('/plugin.zip', pluginFiles())
      const error = await PluginInstallManager.stageFromUrl(zip.url).catch((e) => e)
      expect(error.message).to.match(/development plugins folder/)
      expect(await readPluginsFolder()).to.deep.equal([])
    })

    it('should refuse to stage when plugins are not enabled', async () => {
      await PluginManager.init({ enabled: false })
      const error = await PluginInstallManager.stageFromUrl('https://example.com/p.zip').catch((e) => e)
      expect(error.message).to.equal('Plugins are not enabled')
      const { file } = await uploadZip(pluginFiles())
      expect((await PluginInstallManager.stageFromUpload(file).catch((e) => e)).message).to.equal('Plugins are not enabled')
      expect(await exists(file.tempFilePath)).to.be.false
    })

    it('should stage an uploaded zip and remove the uploaded file', async () => {
      const { file, sha256: zipHash } = await uploadZip(pluginFiles(), '../../zip-plugin.zip')
      const staged = await PluginInstallManager.stageFromUpload(file)
      const json = PluginInstallManager.toStagedJSON(staged)
      expect(json.origin).to.deep.equal({ type: 'file', filename: 'zip-plugin.zip' })
      expect(json.isInsecure).to.be.false
      expect(json.sha256).to.equal(zipHash)
      expect(await exists(file.tempFilePath)).to.be.false
    })

    it('should refuse uploads that are missing, cut off or too big and remove them', async () => {
      expect((await PluginInstallManager.stageFromUpload(undefined).catch((e) => e)).message).to.equal('Upload a plugin zip file in the "file" field')

      const truncated = await uploadZip(pluginFiles())
      truncated.file.truncated = true
      expect((await PluginInstallManager.stageFromUpload(truncated.file).catch((e) => e)).message).to.equal('The file is bigger than 100 MB')
      expect(await exists(truncated.file.tempFilePath)).to.be.false

      PluginRepositoryManager.downloadMaxBytes = 10
      const tooBig = await uploadZip(pluginFiles())
      expect(await PluginInstallManager.stageFromUpload(tooBig.file).catch((e) => e)).to.be.instanceOf(PluginManager.PluginError)
      expect(await exists(tooBig.file.tempFilePath)).to.be.false

      PluginRepositoryManager.downloadMaxBytes = 100 * 1024 * 1024
      const notZip = Path.join(uploadPath, 'not-zip')
      await fs.writeFile(notZip, 'hello')
      expect(await PluginInstallManager.stageFromUpload({ tempFilePath: notZip, name: 'x.zip', size: 5 }).catch((e) => e)).to.be.instanceOf(PluginManager.PluginError)
      expect(await exists(notZip)).to.be.false
      expect(await readPluginsFolder()).to.deep.equal([])
    })

    it('should install a staged plugin from a link, start it and remove the staged folder', async () => {
      const zip = await serveZip('/plugin.zip', pluginFiles({}, 'zip-plugin/'))
      const staged = await PluginInstallManager.stageFromUrl(zip.url)
      const result = await PluginInstallManager.installStaged(staged.id, {})

      expect(result.needsApproval).to.be.false
      expect(result.plugin.status).to.equal('running')
      expect(await countInits()).to.equal(1)
      expect(await readPluginsFolder()).to.deep.equal([PLUGIN_ID])
      expect(PluginInstallManager.staged.size).to.equal(0)

      const record = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(record.source).to.include({ type: 'url', url: zip.url, version: '1.0.0', sha256: zip.sha256 })
      expect(record.source.installedAt).to.be.a('number')
      expect(record.approvedHash).to.equal(result.plugin.hash)

      // The same staged plugin cannot be installed twice
      const again = await PluginInstallManager.installStaged(staged.id, {}).catch((e) => e)
      expect(again.message).to.equal('This plugin was not found. Upload it or enter its link again.')
    })

    it('should install an uploaded plugin with its file name as source', async () => {
      const { file, sha256: zipHash } = await uploadZip(pluginFiles())
      const staged = await PluginInstallManager.stageFromUpload(file)
      await PluginInstallManager.installStaged(staged.id)
      const record = await Database.pluginModel.findByPk(PLUGIN_ID)
      expect(record.source).to.include({ type: 'file', filename: 'zip-plugin.zip', version: '1.0.0', sha256: zipHash })
      expect(record.source).to.not.have.property('url')
    })

    it('should warn before a plugin from somewhere else or an older version replaces the installed one', async () => {
      const stageLink = async (path, version) => PluginInstallManager.stageFromUrl((await serveZip(path, pluginFiles({ version }))).url)
      const getWarnings = (staged) => PluginInstallManager.toStagedJSON(staged).warnings

      const first = await stageLink('/author/plugin/v1/plugin.zip?token=secret', '1.0.0')
      expect(getWarnings(first)).to.deep.equal([])
      const { plugin } = await PluginInstallManager.installStaged(first.id, {})
      expect(plugin.instance.source.url).to.equal(`${baseUrl}/author/plugin/v1/plugin.zip?…`)

      // An update from the same place
      const update = await stageLink('/author/plugin/v2/plugin.zip', '2.0.0')
      expect(getWarnings(update)).to.deep.equal([])
      await PluginInstallManager.installStaged(update.id, {})

      const fork = await stageLink('/someone/plugin/v3/plugin.zip', '3.0.0')
      expect(getWarnings(fork)).to.have.length(1)
      expect(getWarnings(fork)[0]).to.match(/came from ".*\/author\/plugin\/v2\/plugin\.zip", and this version comes from somewhere else.*saved passwords/)

      const { file } = await uploadZip(pluginFiles({ version: '1.5.0' }))
      const older = await PluginInstallManager.stageFromUpload(file)
      expect(getWarnings(older)).to.have.length(2)
      expect(getWarnings(older)[1]).to.match(/^Version 1\.5\.0 is older than the installed version 2\.0\.0\./)

      // The root user can still choose it, and the plugin's log keeps the warnings
      expect((await PluginInstallManager.installStaged(older.id, {})).plugin.manifest.version).to.equal('1.5.0')
      expect(PluginManager.logs.get(PLUGIN_ID).filter((entry) => entry.level === 'warn')).to.have.length(2)
      expect(JSON.stringify([Logger.info.args, Logger.warn.args])).to.not.include('secret')
    })

    it('should warn when a trusted key replaces the key of the installed plugin, and not about the place when the key is the same', async () => {
      const keyA = makeSigningKey()
      const keyB = makeSigningKey()
      const first = await PluginInstallManager.stageFromUrl((await serveZip('/plugin.zip', await signFiles(pluginFiles(), keyA.privateKey))).url)
      await PluginInstallManager.installStaged(first.id, {})
      await PluginSigningManager.addTrustedKey({ publicKey: keyB.publicKey, name: 'Other author' })

      const sameAuthor = await PluginInstallManager.stageFromUpload((await uploadZip(await signFiles(pluginFiles({ version: '1.1.0' }), keyA.privateKey))).file)
      expect(sameAuthor.warnings).to.deep.equal([])

      const otherAuthor = await PluginInstallManager.stageFromUpload((await uploadZip(await signFiles(pluginFiles({ version: '1.1.0' }), keyB.privateKey))).file)
      expect(otherAuthor.signatureRefusal).to.be.null
      expect(otherAuthor.warnings).to.have.length(2)
      expect(otherAuthor.warnings[1]).to.include(getKeyId(keyA.publicKey)).and.to.include(getKeyId(keyB.publicKey)).and.to.include('your trusted key "Other author"')
    })

    it('should leave a plugin waiting for approval unless its permissions were shown', async () => {
      const permissions = { network: ['api.example.com'] }
      const { file } = await uploadZip(pluginFiles({ permissions }))
      let staged = await PluginInstallManager.stageFromUpload(file)
      let result = await PluginInstallManager.installStaged(staged.id)
      expect(result.needsApproval).to.be.true
      expect(result.plugin.status).to.equal('awaitingApproval')
      expect(await countInits()).to.equal(0)

      // Permissions that are not valid approve nothing
      const second = await uploadZip(pluginFiles({ permissions, version: '1.0.1' }))
      staged = await PluginInstallManager.stageFromUpload(second.file)
      result = await PluginInstallManager.installStaged(staged.id, { network: 'everything' })
      expect(result.needsApproval).to.be.true

      const third = await uploadZip(pluginFiles({ permissions, version: '1.0.2' }))
      staged = await PluginInstallManager.stageFromUpload(third.file)
      result = await PluginInstallManager.installStaged(staged.id, permissions)
      expect(result.needsApproval).to.be.false
      expect(result.plugin.status).to.equal('running')
      expect(await countInits()).to.equal(1)
    })

    it('should show the installed version and update it', async () => {
      const first = await uploadZip(pluginFiles())
      await PluginInstallManager.installStaged((await PluginInstallManager.stageFromUpload(first.file)).id)

      const zip = await serveZip('/plugin-2.zip', pluginFiles({ version: '2.0.0' }))
      const staged = await PluginInstallManager.stageFromUrl(zip.url)
      const json = PluginInstallManager.toStagedJSON(staged)
      expect(json.installed).to.deep.include({ name: 'Zip plugin', version: '1.0.0' })
      expect(json.installed.source).to.include({ type: 'file', filename: 'zip-plugin.zip' })

      const result = await PluginInstallManager.installStaged(staged.id)
      expect(result.plugin.status).to.equal('running')
      expect(result.plugin.manifest.version).to.equal('2.0.0')
      expect(await countInits()).to.equal(2)
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).source).to.include({ type: 'url', version: '2.0.0' })
      expect(await readPluginsFolder()).to.deep.equal([PLUGIN_ID])
    })

    it('should show the signature of a staged plugin, and whether its signature would be refused', async () => {
      const key = makeSigningKey()
      let zip = await serveZip('/signed.zip', await signFiles(pluginFiles({}, 'p/'), key.privateKey, 'p/'))
      let json = PluginInstallManager.toStagedJSON(await PluginInstallManager.stageFromUrl(zip.url))
      expect(json.signature).to.deep.equal({ status: 'valid', publicKey: key.publicKey, keyId: getKeyId(key.publicKey), error: null })
      expect(json.signatureRefusal).to.be.null
      await PluginInstallManager.installStaged(json.id)
      expect((await Database.pluginModel.findByPk(PLUGIN_ID)).signingKey).to.equal(key.publicKey)

      // The installed version was signed, so an unsigned update is refused, before and when installing
      zip = await serveZip('/unsigned.zip', pluginFiles({ version: '2.0.0' }))
      json = PluginInstallManager.toStagedJSON(await PluginInstallManager.stageFromUrl(zip.url))
      expect(json.signature.status).to.equal('unsigned')
      expect(json.signatureRefusal).to.match(/this version is not signed/)
      const error = await PluginInstallManager.installStaged(json.id).catch((e) => e)
      expect(error.status).to.equal(400)
      expect(PluginManager.getPlugin(PLUGIN_ID).manifest.version).to.equal('1.0.0')
    })

    it('should answer 404 for unknown staged plugins and ones whose folder was removed', async () => {
      for (const id of ['nope', null, 5]) {
        const error = await PluginInstallManager.installStaged(id).catch((e) => e)
        expect(error.message).to.equal('This plugin was not found. Upload it or enter its link again.')
      }

      const { file } = await uploadZip(pluginFiles())
      const staged = await PluginInstallManager.stageFromUpload(file)
      await fs.rm(staged.extractedPath, { recursive: true, force: true })
      const error = await PluginInstallManager.installStaged(staged.id).catch((e) => e)
      expect(error.message).to.equal('This plugin was not found. Upload it or enter its link again.')
      expect(PluginManager.getPlugin(PLUGIN_ID)).to.not.be.ok
    })

    it('should discard staged plugins on request, after they expire, and when there are too many', async () => {
      const { file } = await uploadZip(pluginFiles())
      const staged = await PluginInstallManager.stageFromUpload(file)
      expect(await PluginInstallManager.discard(staged.id)).to.be.true
      expect(await PluginInstallManager.discard(staged.id)).to.be.false
      expect(await readPluginsFolder()).to.deep.equal([])

      PluginInstallManager.maxAgeMs = 50
      const expiring = await PluginInstallManager.stageFromUpload((await uploadZip(pluginFiles())).file)
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(PluginInstallManager.staged.has(expiring.id)).to.be.false
      expect(await exists(expiring.extractedPath)).to.be.false
      PluginInstallManager.maxAgeMs = 30 * 60 * 1000

      const all = []
      for (let i = 0; i <= MAX_STAGED; i++) {
        all.push(await PluginInstallManager.stageFromUpload((await uploadZip(pluginFiles({ version: `1.0.${i}` }))).file))
      }
      expect(PluginInstallManager.staged.size).to.equal(MAX_STAGED)
      expect(PluginInstallManager.staged.has(all[0].id)).to.be.false
      expect(await exists(all[0].extractedPath)).to.be.false
      expect(await readPluginsFolder()).to.have.length(MAX_STAGED)
    })
  })
})
