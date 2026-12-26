const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const { Readable } = require('stream')
const axios = require('axios')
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
const { getKeyId } = require('../../../server/utils/pluginSignature')
const { makeSigningKey, signFiles } = require('./pluginSigningTestUtils')
const { parseRepositoryIndex, validateRepositoryUrl } = PluginRepositoryManager

const PLUGIN_ID = '4b8f6a2e-6c1d-4f5e-9b3a-2d7c8e9f0a1b'
const OTHER_PLUGIN_ID = '7d2e9c4b-1a3f-4e6d-8b5c-0f9a2e4d6c8b'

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
    name: 'Repo plugin',
    version: '1.0.0',
    apiVersion: 1,
    ...overrides
  }
}

describe('PluginRepositoryManager', () => {
  describe('downloadFile', () => {
    let tempDir
    beforeEach(async () => {
      tempDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-download-test-'))
    })
    afterEach(async () => {
      sinon.restore()
      await fs.rm(tempDir, { recursive: true, force: true })
    })

    /**
     * The site at the first url redirects to the next one, and so on. The last one has the file.
     *
     * @param {string[]} urls
     * @returns {Readable[]} the body of each response
     */
    const stubRedirects = (...urls) => {
      const bodies = urls.map(() => Readable.from([Buffer.from('zip bytes')]))
      sinon.stub(axios, 'get').callsFake(async (url) => {
        const index = urls.indexOf(url)
        const next = urls[index + 1]
        return { status: next ? 302 : 200, headers: next ? { location: next } : {}, data: bodies[index] }
      })
      return bodies
    }

    for (const [what, urls] of [
      ['ends at http', ['https://example.com/plugin.zip', 'http://example.com/plugin.zip']],
      // Whoever changes the answer of the http site chooses the https site
      ['goes over http, back to https', ['https://example.com/plugin.zip', 'http://mirror.example.com/plugin.zip', 'https://evil.example.com/plugin.zip']]
    ]) {
      it(`should refuse a https link that ${what}, before saving anything`, async () => {
        const [firstBody] = stubRedirects(...urls)
        const filePath = Path.join(tempDir, 'plugin.zip')
        const error = await PluginRepositoryManager.downloadFile(urls[0], filePath).catch((e) => e)
        expect(error).to.be.instanceOf(Error)
        expect(error.message).to.equal('The download redirected from https to http')
        expect(axios.get.callCount).to.equal(1)
        expect(firstBody.destroyed).to.be.true
        await fs.access(filePath).then(
          () => expect.fail('the file was saved'),
          () => {}
        )
        sinon.restore()

        stubRedirects(...urls)
        const indexError = await PluginRepositoryManager.fetchIndex(urls[0]).catch((e) => e)
        expect(indexError.message).to.equal('The repository redirected from https to http')
      })
    }

    it('should download https links that stay on https, and http links', async () => {
      stubRedirects('https://example.com/plugin.zip', 'https://cdn.example.com/plugin.zip')
      const filePath = Path.join(tempDir, 'a.zip')
      expect(await PluginRepositoryManager.downloadFile('https://example.com/plugin.zip', filePath)).to.equal(sha256(Buffer.from('zip bytes')))
      sinon.restore()
      stubRedirects('http://example.com/plugin.zip', 'https://example.com/plugin.zip', 'http://example.com/other.zip')
      expect(await PluginRepositoryManager.downloadFile('http://example.com/plugin.zip', Path.join(tempDir, 'b.zip'))).to.equal(sha256(Buffer.from('zip bytes')))
    })

    it('should follow relative redirects of a real server, but not forever', async () => {
      const server = http.createServer((req, res) => {
        const count = Number(req.url.slice(1))
        if (count === 0) return res.end('zip bytes')
        res.writeHead(302, { Location: count > 100 ? req.url : String(count - 1) })
        res.end('moved')
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      try {
        const baseUrl = `http://127.0.0.1:${server.address().port}`
        expect(await PluginRepositoryManager.downloadFile(`${baseUrl}/5`, Path.join(tempDir, 'a.zip'))).to.equal(sha256(Buffer.from('zip bytes')))
        const error = await PluginRepositoryManager.downloadFile(`${baseUrl}/101`, Path.join(tempDir, 'b.zip')).catch((e) => e)
        expect(error.message).to.equal('Could not download the plugin: there were too many redirects')
      } finally {
        server.closeAllConnections()
        await new Promise((resolve) => server.close(resolve))
      }
    })
  })

  describe('extractZip', () => {
    let tempDir
    let outputPath
    beforeEach(async () => {
      tempDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-extract-test-'))
      outputPath = Path.join(tempDir, 'out')
      await fs.mkdir(outputPath)
    })
    afterEach(() => fs.rm(tempDir, { recursive: true, force: true }))

    /**
     * Change the uncompressed size that the zip declares for its only file
     *
     * @param {Buffer} zip
     * @param {number} size
     */
    const declareSize = (zip, size) => {
      const patched = Buffer.from(zip)
      patched.writeUInt32LE(size, patched.indexOf(Buffer.from('PK\x01\x02', 'latin1')) + 24)
      return patched
    }

    /** @param {Buffer} zip */
    const extract = async (zip) => {
      const zipPath = Path.join(tempDir, 'plugin.zip')
      await fs.writeFile(zipPath, zip)
      return PluginRepositoryManager.extractZip(zipPath, outputPath)
    }

    it('should extract files and folders, also of zips made while streaming', async () => {
      const big = crypto.randomBytes(300 * 1024).toString('hex')
      await extract(await createZip({ 'manifest.json': '{}', 'lib/a/b.js': 'deep', 'empty.txt': '', 'big.txt': big }))
      expect(await fs.readFile(Path.join(outputPath, 'manifest.json'), 'utf8')).to.equal('{}')
      expect(await fs.readFile(Path.join(outputPath, 'lib', 'a', 'b.js'), 'utf8')).to.equal('deep')
      expect(await fs.readFile(Path.join(outputPath, 'empty.txt'), 'utf8')).to.equal('')
      expect(await fs.readFile(Path.join(outputPath, 'big.txt'), 'utf8')).to.equal(big)
    })

    // archiver writes "/" and cleans up "../" in names, so the bytes are patched
    const renameEntry = (zip, from, to) => Buffer.from(zip.toString('latin1').split(from).join(to), 'latin1')

    it('should extract zips with backslashes in the names, as Compress-Archive in PowerShell 5.1 writes them', async () => {
      const zip = await createZip({ 'manifest.json': '{}', 'lib/a/b.js': 'deep' })
      await extract(renameEntry(zip, 'lib/a/b.js', 'lib\\a\\b.js'))
      expect((await fs.readdir(outputPath)).sort()).to.deep.equal(['lib', 'manifest.json'])
      expect(await fs.readFile(Path.join(outputPath, 'lib', 'a', 'b.js'), 'utf8')).to.equal('deep')
    })

    it('should refuse names that lead out of the folder, with slashes or backslashes, before writing anything', async () => {
      const zip = await createZip({ 'manifest.json': '{}', 'AAA/evil.js': 'pwned' })
      // As long as "AAA/evil.js", because the zip has the length of the name
      const names = ['../aevil.js', '..\\aevil.js', 'a/../../b.j', 'a\\..\\..\\b.j', 'a/..\\..\\b.j', '/AA/evil.js', '\\AA\\evil.js', '\\\\A\\evil.js', 'C:\\Aevil.js', 'C:AAevil.js']
      for (const name of names) {
        const error = await extract(renameEntry(zip, 'AAA/evil.js', name)).catch((e) => e)
        expect(error, name).to.be.instanceOf(Error)
        expect(error.message, name).to.equal(`The plugin download is not a usable zip file: Malicious entry: ${name}`)
      }
      expect(await fs.readdir(outputPath)).to.deep.equal([])
      expect((await fs.readdir(tempDir)).sort()).to.deep.equal(['out', 'plugin.zip'])
    })

    it('should stop at the declared size of a file that unpacks to more', async () => {
      // archiver sets the data descriptor flag, for which node-stream-zip does not check sizes
      const zip = await createZip({ 'bomb.bin': Buffer.alloc(20 * 1024 * 1024) })
      expect(zip.length).to.be.below(100 * 1024)
      expect(zip.readUInt16LE(6) & 0x8).to.equal(0x8)
      const error = await extract(declareSize(zip, 1)).catch((e) => e)
      expect(error).to.be.instanceOf(Error)
      expect(error.message).to.equal('The plugin download is not a usable zip file: "bomb.bin" is bigger than the zip says')
      expect((await fs.stat(Path.join(outputPath, 'bomb.bin')).catch(() => ({ size: 0 }))).size).to.be.at.most(1)
    })

    it('should refuse a file that unpacks to less than its declared size, and too big a total', async () => {
      const zip = await createZip({ 'a.txt': 'abc' })
      expect((await extract(declareSize(zip, 4)).catch((e) => e)).message).to.match(/"a.txt" is smaller than the zip says/)
      expect((await extract(declareSize(zip, 301 * 1024 * 1024)).catch((e) => e)).message).to.match(/bigger than 300 MB/)
    })
  })

  describe('validateRepositoryUrl', () => {
    it('should accept http(s) urls without credentials and drop the fragment', () => {
      expect(validateRepositoryUrl('https://example.com/plugins.json#top')).to.deep.equal({ url: 'https://example.com/plugins.json' })
      expect(validateRepositoryUrl(' http://192.168.1.2:8080/index.json ')).to.deep.equal({ url: 'http://192.168.1.2:8080/index.json' })
      expect(validateRepositoryUrl('ftp://example.com/index.json').error).to.match(/http/)
      expect(validateRepositoryUrl('file:///etc/passwd').error).to.match(/http/)
      expect(validateRepositoryUrl('https://user:pass@example.com/index.json').error).to.match(/username or password/)
      expect(validateRepositoryUrl('not a url').error).to.match(/not a valid URL/)
      expect(validateRepositoryUrl('').error).to.be.a('string')
      expect(validateRepositoryUrl(undefined).error).to.be.a('string')
    })
  })

  describe('parseRepositoryIndex', () => {
    it('should read the example index in the docs without warnings', () => {
      // Tests run from the repository root
      const json = JSON.parse(require('fs').readFileSync(Path.resolve(process.cwd(), 'docs/plugins/repository.example.json'), 'utf8'))
      const { index, error } = parseRepositoryIndex(json, 'https://example.com/abs/plugins.json')
      expect(error).to.be.null
      expect(index.warnings).to.deep.equal([])
      expect(index.plugins).to.have.length(1)
      const [latest, older] = index.plugins[0].releases
      expect(latest.version).to.equal('1.0.0')
      expect(latest.downloadUrl).to.equal('https://example.com/abs/releases/example-plugin-1.0.0.zip')
      expect(latest.permissions).to.deep.equal({ network: [{ configField: 'webhookUrl' }], events: ['mediaProgress.finished'], libraryItems: true, users: true, fullAccess: false, htmlPages: false })
      expect(index.plugins[0].publicKey).to.be.a('string')
      expect(older.apiVersion).to.equal(0)
      // Plugins for API version 0 run inside the server
      expect(older.permissions.fullAccess).to.be.true
    })

    const release = (overrides = {}) => ({ version: '1.0.0', downloadUrl: 'releases/plugin-1.0.0.zip', sha256: 'A'.repeat(64), ...overrides })

    it('should normalize plugins and releases', () => {
      const { index, error } = parseRepositoryIndex(
        {
          name: 'My plugins',
          description: 'Plugins I made',
          plugins: [
            {
              id: PLUGIN_ID.toUpperCase(),
              name: 'Repo plugin',
              owner: 'me',
              repositoryUrl: 'https://example.com/source',
              documentationUrl: 'javascript:alert(1)',
              releases: [release(), release({ version: '1.2.0', apiVersion: 1, requiredServerVersion: '>=2.40.0', changelog: 'Fixes', downloadUrl: 'https://cdn.example.com/p.zip' })]
            }
          ]
        },
        'https://example.com/abs/index.json'
      )
      expect(error).to.be.null
      expect(index.name).to.equal('My plugins')
      expect(index.warnings).to.deep.equal([])
      const [plugin] = index.plugins
      expect(plugin.id).to.equal(PLUGIN_ID)
      expect(plugin.documentationUrl).to.be.null
      expect(plugin.releases.map((r) => r.version)).to.deep.equal(['1.2.0', '1.0.0'])
      expect(plugin.releases[1]).to.deep.equal({
        version: '1.0.0',
        apiVersion: 0,
        requiredServerVersion: null,
        downloadUrl: 'https://example.com/abs/releases/plugin-1.0.0.zip',
        sha256: 'a'.repeat(64),
        changelog: null,
        releasedAt: null,
        // Plugins written for API version 0 always have full access
        permissions: { network: [], events: [], libraryItems: false, users: false, fullAccess: true, htmlPages: false }
      })
      expect(plugin.releases[0].downloadUrl).to.equal('https://cdn.example.com/p.zip')
      // null when the index does not list the permissions of an API version 1 release
      expect(plugin.releases[0].permissions).to.be.null
    })

    it('should skip invalid plugins and releases with warnings', () => {
      const { index } = parseRepositoryIndex(
        {
          name: 'Mixed',
          plugins: [
            'nope',
            { id: 'not-a-uuid', name: 'Bad id', releases: [release()] },
            { id: PLUGIN_ID, name: 'Good', releases: [release(), release({ version: 'one' }), release({ version: '1.0.0' }), release({ version: '2.0.0', sha256: 'xyz' }), release({ version: '3.0.0', downloadUrl: 'ftp://example.com/p.zip' }), release({ version: '4.0.0', requiredServerVersion: 'whenever' }), release({ version: '5.0.0', apiVersion: 'one' })] },
            { id: PLUGIN_ID, name: 'Same id', releases: [release()] },
            { id: OTHER_PLUGIN_ID, name: 'No releases', releases: [] }
          ]
        },
        'https://example.com/index.json'
      )
      expect(index.plugins.map((p) => p.name)).to.deep.equal(['Good'])
      expect(index.plugins[0].releases.map((r) => r.version)).to.deep.equal(['1.0.0'])
      expect(index.warnings).to.have.length(10)
    })

    it('should read the signing key of a plugin, and skip plugins with an invalid one', () => {
      const publicKey = makeSigningKey().publicKey
      const { index } = parseRepositoryIndex(
        {
          name: 'Signed',
          plugins: [
            { id: PLUGIN_ID, name: 'Signed', publicKey, releases: [release()] },
            { id: OTHER_PLUGIN_ID, name: 'Bad key', publicKey: 'not a key', releases: [release()] }
          ]
        },
        'https://example.com/index.json'
      )
      expect(index.plugins.map((p) => [p.name, p.publicKey])).to.deep.equal([['Signed', publicKey]])
      expect(index.warnings).to.have.length(1)
      expect(index.warnings[0]).to.match(/invalid "publicKey"/)
    })

    it('should reject indexes without a name or plugins', () => {
      expect(parseRepositoryIndex([], 'https://example.com').error).to.be.a('string')
      expect(parseRepositoryIndex({ plugins: [] }, 'https://example.com').error).to.match(/"name"/)
      expect(parseRepositoryIndex({ name: 'x' }, 'https://example.com').error).to.match(/"plugins"/)
    })
  })

  describe('with a repository server', () => {
    /** @type {http.Server} */
    let server
    let baseUrl
    /** @type {Object<string, { status?: number, body: Buffer|string, contentType?: string }>} */
    let routes
    let pluginsPath

    /**
     * Serve a plugin release zip and return its index entry
     *
     * @param {string} path
     * @param {Object<string, string>} files
     * @param {Object} [releaseOverrides]
     */
    async function serveRelease(path, files, releaseOverrides = {}) {
      const zip = await createZip(files)
      routes[path] = { body: zip, contentType: 'application/zip' }
      const manifest = JSON.parse(Object.entries(files).find(([name]) => name.endsWith('manifest.json'))[1])
      return { version: manifest.version, apiVersion: manifest.apiVersion, downloadUrl: path.slice(1), sha256: sha256(zip), ...releaseOverrides }
    }

    function serveIndex(path, plugins, name = 'Test repository') {
      routes[path] = { body: JSON.stringify({ name, plugins }), contentType: 'application/json' }
      return `${baseUrl}${path}`
    }

    const releaseFiles = (manifestOverrides = {}, folder = '') => ({
      [`${folder}manifest.json`]: JSON.stringify(pluginManifest(manifestOverrides)),
      [`${folder}index.js`]: PLUGIN_INDEX_JS
    })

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
        res.writeHead(route.status || 200, { 'Content-Type': route.contentType || 'application/octet-stream' })
        res.end(route.body)
      })
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      baseUrl = `http://127.0.0.1:${server.address().port}`

      pluginsPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-repo-test-'))
      await PluginManager.init({ pluginsPath, enabled: true, devPluginsPath: null })
      PluginRepositoryManager.indexCache.clear()
    })

    afterEach(async () => {
      await PluginManager.init({ enabled: false })
      PluginRepositoryManager.downloadMaxBytes = 100 * 1024 * 1024
      sinon.restore()
      await new Promise((resolve) => server.close(resolve))
      await fs.rm(pluginsPath, { recursive: true, force: true })
      await Database.sequelize.close()
    })

    /** @returns {Promise<number>} how often the test plugin started */
    const countInits = async () => (await Database.pluginModel.findByPk(PLUGIN_ID))?.extraData?.inits || 0
    /** @returns {Promise<string[]>} the plugins folder without the data folder of plugins */
    const readPluginsFolder = async () => (await fs.readdir(pluginsPath)).filter((name) => name !== '.data')

    describe('repositories', () => {
      it('should add a repository after loading its index, and refuse the same url twice', async () => {
        const url = serveIndex('/index.json', [])
        const repository = await PluginRepositoryManager.addRepository(url)
        expect(repository).to.include({ url, name: 'Test repository' })

        const setting = await Database.models.setting.findByPk('plugin-repositories')
        expect(setting.value.id).to.equal('plugin-repositories')
        expect(setting.value.repositories).to.deep.equal([repository])

        const error = await PluginRepositoryManager.addRepository(url).catch((e) => e)
        expect(error.status).to.equal(409)

        const [json] = await PluginRepositoryManager.getRepositoriesJSON()
        expect(json).to.include({ id: repository.id, url, name: 'Test repository', isInsecure: true, error: null, pluginCount: 0 })
      })

      it('should not add repositories that cannot be loaded', async () => {
        routes['/broken.json'] = { body: '{ not json' }
        routes['/invalid.json'] = { body: JSON.stringify({ plugins: [] }) }
        routes['/error.json'] = { status: 500, body: 'oops' }
        for (const [path, message] of [
          ['/missing.json', /HTTP 404/],
          ['/error.json', /HTTP 500/],
          ['/broken.json', /not valid JSON/],
          ['/invalid.json', /needs a "name"/]
        ]) {
          const error = await PluginRepositoryManager.addRepository(`${baseUrl}${path}`).catch((e) => e)
          expect(error.status).to.equal(400)
          expect(error.message).to.match(message)
        }
        expect((await PluginRepositoryManager.addRepository('ftp://example.com').catch((e) => e)).status).to.equal(400)
        expect(await PluginRepositoryManager.getRepositories()).to.deep.equal([])
      })

      it('should remove a repository', async () => {
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', []))
        await PluginRepositoryManager.removeRepository(repository.id)
        expect(await PluginRepositoryManager.getRepositories()).to.deep.equal([])
        expect((await PluginRepositoryManager.removeRepository(repository.id).catch((e) => e)).status).to.equal(404)
      })
    })

    describe('catalog and installs', () => {
      it('should list plugins with the newest release that can run on this server', async () => {
        const release1 = await serveRelease('/p-1.0.0.zip', releaseFiles())
        const releaseFuture = await serveRelease('/p-9.0.0.zip', releaseFiles({ version: '9.0.0' }), { requiredServerVersion: '>=99.0.0' })
        const releaseApi = await serveRelease('/p-8.0.0.zip', releaseFiles({ version: '8.0.0' }), { apiVersion: 7 })
        await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release1, releaseFuture, releaseApi] }]))

        const catalog = await PluginRepositoryManager.getCatalog()
        expect(catalog.repositories).to.have.length(1)
        const [plugin] = catalog.plugins
        expect(plugin.latestVersion).to.equal('1.0.0')
        expect(plugin.releases.map((r) => [r.version, !!r.incompatibility])).to.deep.equal([
          ['9.0.0', true],
          ['8.0.0', true],
          ['1.0.0', false]
        ])
        expect(plugin.installed).to.be.null
        expect(plugin.updateAvailable).to.be.false
        expect(plugin.releases.map((r) => r.installedComparison)).to.deep.equal([null, null, null])
      })

      it('should download, check and install a plugin, then update it from the same repository', async () => {
        const release1 = await serveRelease('/p-1.0.0.zip', releaseFiles({}, 'repo-plugin-1.0.0/'))
        const indexPath = '/index.json'
        const repository = await PluginRepositoryManager.addRepository(serveIndex(indexPath, [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release1] }]))

        const { plugin, message } = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID })
        expect(message).to.be.null
        expect(plugin.status).to.equal('running')
        expect(await countInits()).to.equal(1)
        // Plugins from repositories that do not ask for full access run in their own process
        expect(plugin.process.pid).to.be.a('number').and.not.equal(process.pid)
        expect(await fs.readdir(pluginsPath)).to.have.members([PLUGIN_ID, '.data'])
        expect(await fs.readdir(Path.join(pluginsPath, PLUGIN_ID))).to.have.members(['manifest.json', 'index.js'])
        const record = await Database.pluginModel.findByPk(PLUGIN_ID)
        expect(record.source).to.include({ type: 'repository', repositoryId: repository.id, version: '1.0.0', sha256: release1.sha256, downloadUrl: `${baseUrl}/p-1.0.0.zip` })

        const release2 = await serveRelease('/p-1.1.0.zip', releaseFiles({ version: '1.1.0' }))
        serveIndex(indexPath, [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release1, release2] }])
        let [catalogPlugin] = (await PluginRepositoryManager.getCatalog({ refresh: true })).plugins
        expect(catalogPlugin.installed).to.deep.equal({ version: '1.0.0', status: 'running', isFromThisRepository: true })
        expect(catalogPlugin.updateAvailable).to.be.true
        // Compared with semver, also for versions the index does not list
        expect(catalogPlugin.releases.map((r) => [r.version, r.installedComparison])).to.deep.equal([
          ['1.1.0', 1],
          ['1.0.0', 0]
        ])
        serveIndex(indexPath, [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release2] }])
        ;[catalogPlugin] = (await PluginRepositoryManager.getCatalog({ refresh: true })).plugins
        expect(catalogPlugin.releases.map((r) => [r.version, r.installedComparison])).to.deep.equal([['1.1.0', 1]])

        const updated = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID })
        expect(updated.plugin.manifest.version).to.equal('1.1.0')
        expect(updated.plugin.status).to.equal('running')
        expect(await countInits()).to.equal(2)
        ;[catalogPlugin] = (await PluginRepositoryManager.getCatalog()).plugins
        expect(catalogPlugin.updateAvailable).to.be.false
      })

      it('should approve the permissions shown in the catalog and leave a plugin that needs more waiting for approval', async () => {
        const permissions = { network: ['api.example.com'], events: ['user.login'] }
        const normalized = { network: ['api.example.com'], events: ['user.login'], libraryItems: false, users: false, fullAccess: false, htmlPages: false }
        const release1 = await serveRelease('/p-1.0.0.zip', releaseFiles({ permissions }), { permissions })
        // The index says version 2 needs the same permissions, but its manifest also asks for users
        const release2 = await serveRelease('/p-2.0.0.zip', releaseFiles({ version: '2.0.0', permissions: { ...permissions, users: true } }), { permissions })
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release2, release1] }]))
        const [catalogPlugin] = (await PluginRepositoryManager.getCatalog()).plugins
        expect(catalogPlugin.releases.map((r) => r.permissions)).to.deep.equal([normalized, normalized])

        // Without the permissions the root user saw, nothing is approved
        let result = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '1.0.0' })
        expect(result.needsApproval).to.be.true
        expect(result.plugin.status).to.equal('awaitingApproval')
        expect(result.message).to.equal('"Repo plugin" v1.0.0 was installed, but it needs permissions that were not approved: connect to api.example.com; server events user.login. Check them and approve the plugin to start it.')
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).approvedHash).to.be.null
        expect(await countInits()).to.equal(0)

        result = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '1.0.0', permissions })
        expect(result.needsApproval).to.be.false
        expect(result.message).to.be.null
        expect(result.plugin.status).to.equal('running')
        expect(await countInits()).to.equal(1)

        // The update needs more than the approved version and the catalog together
        result = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '2.0.0', permissions })
        expect(result.needsApproval).to.be.true
        expect(result.message).to.match(/needs permissions that were not approved: look up users\./)
        expect(result.plugin.status).to.equal('awaitingApproval')
        expect(result.plugin.manifest.version).to.equal('2.0.0')
        expect(await countInits()).to.equal(1)

        const approved = await PluginManager.enablePlugin(PLUGIN_ID, { hash: result.plugin.hash })
        expect(approved.status).to.equal('running')
        expect(await countInits()).to.equal(2)
      })

      it('should not need approval again for an update that needs no new permissions', async () => {
        const permissions = { network: ['api.example.com'] }
        const release1 = await serveRelease('/p-1.0.0.zip', releaseFiles({ permissions }), { permissions })
        // An index that does not list permissions shows none, but the approved version had them
        const release2 = await serveRelease('/p-2.0.0.zip', releaseFiles({ version: '2.0.0', permissions }))
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release2, release1] }]))
        const [catalogPlugin] = (await PluginRepositoryManager.getCatalog()).plugins
        expect(catalogPlugin.releases.map((r) => r.permissions)).to.deep.equal([null, { network: ['api.example.com'], events: [], libraryItems: false, users: false, fullAccess: false, htmlPages: false }])

        await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '1.0.0', permissions })
        const result = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '2.0.0' })
        expect(result.needsApproval).to.be.false
        expect(result.plugin.status).to.equal('running')
        expect(result.plugin.manifest.version).to.equal('2.0.0')
        expect(await countInits()).to.equal(2)
      })

      it('should refuse permissions that are not valid', async () => {
        const release = await serveRelease('/p-1.0.0.zip', releaseFiles({ permissions: { users: true } }), { permissions: { users: true } })
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release] }]))
        // Invalid permissions approve nothing
        const result = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, permissions: { users: 'yes' } })
        expect(result.needsApproval).to.be.true
        expect(result.plugin.status).to.equal('awaitingApproval')
      })

      it('should only install releases signed with the key the repository lists', async () => {
        const key = makeSigningKey()
        const other = makeSigningKey()
        const signed = await serveRelease('/p-1.0.0.zip', await signFiles(releaseFiles(), key.privateKey))
        const wrongKey = await serveRelease('/p-2.0.0.zip', await signFiles(releaseFiles({ version: '2.0.0' }), other.privateKey))
        const unsigned = await serveRelease('/p-3.0.0.zip', releaseFiles({ version: '3.0.0' }))
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', publicKey: key.publicKey, releases: [unsigned, wrongKey, signed] }]))

        const [catalogPlugin] = (await PluginRepositoryManager.getCatalog()).plugins
        expect(catalogPlugin.signingKey).to.deep.equal({ publicKey: key.publicKey, keyId: getKeyId(key.publicKey) })

        let error = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '3.0.0' }).catch((e) => e)
        expect(error.message).to.match(/this release is not signed/)
        error = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '2.0.0' }).catch((e) => e)
        expect(error.message).to.match(/repository lists key/)
        expect(PluginManager.getPlugin(PLUGIN_ID)).to.not.be.ok

        const result = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '1.0.0' })
        expect(result.plugin.signature.status).to.equal('valid')
        expect((await Database.pluginModel.findByPk(PLUGIN_ID)).signingKey).to.equal(key.publicKey)
      })

      it('should install a chosen older version', async () => {
        const release1 = await serveRelease('/p-1.0.0.zip', releaseFiles())
        const release2 = await serveRelease('/p-2.0.0.zip', releaseFiles({ version: '2.0.0' }))
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release2, release1] }]))

        const { plugin } = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '1.0.0' })
        expect(plugin.manifest.version).to.equal('1.0.0')
        expect((await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: '3.0.0' }).catch((e) => e)).status).to.equal(404)
      })

      it('should refuse downloads that do not match the repository index', async () => {
        const goodRelease = await serveRelease('/p-1.0.0.zip', releaseFiles())
        const wrongId = await serveRelease('/wrong-id.zip', releaseFiles({ id: OTHER_PLUGIN_ID }))
        const wrongVersion = await serveRelease('/wrong-version.zip', releaseFiles({ version: '1.0.1' }), { version: '1.0.2' })
        const noManifest = await serveRelease('/no-manifest.zip', { 'a/manifest.json': JSON.stringify(pluginManifest()), 'b/index.js': PLUGIN_INDEX_JS })
        const cases = [
          [{ ...goodRelease, version: '1.0.3', sha256: 'b'.repeat(64) }, /does not match the sha256 checksum/],
          [{ ...wrongId, version: '1.0.0' }, /has id/],
          [wrongVersion, /has version "1.0.1"/],
          [{ ...noManifest, version: '1.0.4' }, /no manifest.json/]
        ]
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: cases.map(([release]) => release) }]))

        for (const [release, message] of cases) {
          const error = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID, version: release.version }).catch((e) => e)
          expect(error.status, release.version).to.equal(400)
          expect(error.message).to.match(message)
        }
        expect(PluginManager.getPlugin(PLUGIN_ID)).to.be.null
        expect(await countInits()).to.equal(0)
        // Temporary files are removed
        expect(await fs.readdir(pluginsPath)).to.deep.equal([])
      })

      it('should refuse zips with paths outside the plugin folder', async () => {
        // archiver cleans up "../" in names, so write "AA/" and patch the bytes
        const zip = await createZip({ 'manifest.json': JSON.stringify(pluginManifest()), 'index.js': PLUGIN_INDEX_JS, 'AA/evil.js': 'pwned' })
        const patched = Buffer.from(zip.toString('latin1').split('AA/evil.js').join('../evil.js'), 'latin1')
        routes['/evil.zip'] = { body: patched }
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [{ version: '1.0.0', apiVersion: 1, downloadUrl: 'evil.zip', sha256: sha256(patched) }] }]))

        const error = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID }).catch((e) => e)
        expect(error.status).to.equal(400)
        expect(error.message).to.match(/Malicious entry/)
        await fs.access(Path.join(Path.dirname(pluginsPath), 'evil.js')).then(
          () => expect.fail('evil.js was written outside the plugins folder'),
          () => {}
        )
        expect(await fs.readdir(pluginsPath)).to.deep.equal([])
      })

      it('should stop downloads that are too big', async () => {
        const release = await serveRelease('/p-1.0.0.zip', { ...releaseFiles(), 'big.bin': crypto.randomBytes(64 * 1024) })
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release] }]))
        PluginRepositoryManager.downloadMaxBytes = 16 * 1024

        const error = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID }).catch((e) => e)
        expect(error.status).to.equal(400)
        expect(error.message).to.match(/bigger than/)
        expect(await fs.readdir(pluginsPath)).to.deep.equal([])
      })

      it('should not show the query of links, which can hold an access token', async () => {
        const release = await serveRelease('/plugin.zip?token=tok-123', releaseFiles())
        const url = serveIndex('/index.json?token=tok-123', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release] }])
        const repository = await PluginRepositoryManager.addRepository(url)
        const { plugin } = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID })
        expect(plugin.status).to.equal('running')

        const shown = JSON.stringify([PluginManager.toJSONForAdmin(plugin), await PluginRepositoryManager.getCatalog(), await PluginRepositoryManager.getRepositoriesJSON(), Logger.info.args, Logger.warn.args])
        expect(shown).to.include('/index.json?…')
        expect(shown).to.include('/plugin.zip?…')
        expect(shown).to.not.include('tok-123')
      })

      it('should only update a plugin from the repository it was installed from', async () => {
        const release = await serveRelease('/p-1.0.0.zip', releaseFiles())
        const releaseB = await serveRelease('/p-2.0.0.zip', releaseFiles({ version: '2.0.0' }))
        const repoA = await PluginRepositoryManager.addRepository(serveIndex('/a.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release] }], 'Repo A'))
        const repoB = await PluginRepositoryManager.addRepository(serveIndex('/b.json', [{ id: PLUGIN_ID, name: 'Look-alike', releases: [releaseB] }], 'Repo B'))
        await PluginRepositoryManager.installPlugin({ repositoryId: repoA.id, pluginId: PLUGIN_ID })

        const catalog = await PluginRepositoryManager.getCatalog()
        const fromB = catalog.plugins.find((p) => p.repositoryId === repoB.id)
        expect(fromB.installConflict).to.match(/Installed from the repository "Repo A"/)
        expect(fromB.updateAvailable).to.be.false

        const error = await PluginRepositoryManager.installPlugin({ repositoryId: repoB.id, pluginId: PLUGIN_ID }).catch((e) => e)
        expect(error.status).to.equal(409)
        expect(PluginManager.getPlugin(PLUGIN_ID).manifest.version).to.equal('1.0.0')
      })

      it('should keep updating a plugin after its repository is removed and added again', async () => {
        const release = await serveRelease('/p-1.0.0.zip', releaseFiles())
        const indexUrl = serveIndex('/a.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release] }], 'Repo A')
        const firstRepository = await PluginRepositoryManager.addRepository(indexUrl)
        await PluginRepositoryManager.installPlugin({ repositoryId: firstRepository.id, pluginId: PLUGIN_ID })
        await PluginRepositoryManager.removeRepository(firstRepository.id)

        const releaseB = await serveRelease('/p-2.0.0.zip', releaseFiles({ version: '2.0.0' }))
        serveIndex('/a.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [releaseB, release] }], 'Repo A')
        const repository = await PluginRepositoryManager.addRepository(indexUrl)
        expect(repository.id).to.not.equal(firstRepository.id)

        const catalog = await PluginRepositoryManager.getCatalog()
        const catalogPlugin = catalog.plugins.find((p) => p.id === PLUGIN_ID)
        expect(catalogPlugin.installConflict).to.be.null
        expect(catalogPlugin.installed.isFromThisRepository).to.be.true
        expect(catalogPlugin.updateAvailable).to.be.true

        const { plugin } = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID })
        expect(plugin.manifest.version).to.equal('2.0.0')
        expect(plugin.instance.source.repositoryId).to.equal(repository.id)
      })

      it('should replace a plugin that was copied into the plugins folder by hand', async () => {
        await fs.mkdir(Path.join(pluginsPath, 'manual'))
        await fs.writeFile(Path.join(pluginsPath, 'manual', 'manifest.json'), JSON.stringify(pluginManifest({ version: '0.9.0' })))
        await fs.writeFile(Path.join(pluginsPath, 'manual', 'index.js'), PLUGIN_INDEX_JS)
        await PluginManager.reloadAll()
        expect(PluginManager.getPlugin(PLUGIN_ID).status).to.equal('awaitingApproval')

        const release = await serveRelease('/p-1.0.0.zip', releaseFiles())
        const repository = await PluginRepositoryManager.addRepository(serveIndex('/index.json', [{ id: PLUGIN_ID, name: 'Repo plugin', releases: [release] }]))
        const { plugin } = await PluginRepositoryManager.installPlugin({ repositoryId: repository.id, pluginId: PLUGIN_ID })
        expect(plugin.status).to.equal('running')
        expect(plugin.path).to.equal(Path.join(pluginsPath, 'manual'))
        expect(plugin.manifest.version).to.equal('1.0.0')
      })
    })
  })
})
