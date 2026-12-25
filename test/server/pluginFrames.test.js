const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')
const http = require('http')
const express = require('express')
const { symlinkFile, symlinkFolder } = require('./symlinkTestUtils')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const TokenManager = require('../../server/auth/TokenManager')
const PluginManager = require('../../server/managers/PluginManager')
const PluginController = require('../../server/controllers/PluginController')
const { hashPluginFolder } = require('../../server/utils/pluginFiles')
const { validatePluginManifest, getUnapprovedPermissions, describePermissions } = require('../../server/utils/pluginManifest')
const { createFrameToken, verifyFrameToken, resolveUiFile, resolveSdkFile, getFrameHeaders, getWebAppSecurityPolicy, FRAME_TOKEN_TTL_SECONDS, FRAME_CONTENT_SECURITY_POLICY } = require('../../server/utils/pluginFrames')

const PLUGIN_ID = '7a1c3e52-9b0d-4f6e-8c21-3d5f7a9b1c2e'
const SECRET = 'test-token-secret'

describe('Plugin HTML pages', () => {
  describe('manifest', () => {
    const manifest = (overrides = {}) => ({ id: PLUGIN_ID, name: 'Frames', version: '1.0.0', apiVersion: 1, permissions: { htmlPages: true }, ...overrides })

    it('should accept pages with an .html file in the "ui" folder', () => {
      const { manifest: result, errors } = validatePluginManifest(
        manifest({
          pages: [
            { name: 'chart', label: 'Chart', html: 'charts/chart.html' },
            { name: 'list', label: 'List' }
          ]
        })
      )
      expect(errors).to.deep.equal([])
      expect(result.pages.map((page) => page.html)).to.deep.equal(['charts/chart.html', null])
      expect(result.permissions.htmlPages).to.be.true
    })

    it('should refuse paths outside the "ui" folder, hidden files and files that are not HTML', () => {
      for (const html of ['../index.html', '/chart.html', 'a/../chart.html', '.hidden.html', 'a/.b/chart.html', 'chart.js', 'a//chart.html', 'a\\chart.html', '', 5]) {
        const { errors } = validatePluginManifest(manifest({ pages: [{ name: 'chart', label: 'Chart', html }] }))
        expect(errors, String(html)).to.have.length(1)
        expect(errors[0], String(html)).to.include('"pages[0].html" must be the path of an .html file')
      }
    })

    it('should need the "htmlPages" permission for HTML pages', () => {
      const { errors } = validatePluginManifest(manifest({ permissions: {}, pages: [{ name: 'chart', label: 'Chart', html: 'chart.html' }] }))
      expect(errors).to.deep.equal(['"pages[0].html" needs the "htmlPages" permission'])
      // Full access includes it
      expect(validatePluginManifest(manifest({ permissions: { fullAccess: true }, pages: [{ name: 'chart', label: 'Chart', html: 'chart.html' }] })).errors).to.deep.equal([])
    })

    it('should ask for approval again when an update adds HTML pages, and describe the permission', () => {
      const none = { network: [], events: [], libraryItems: false, users: false, fullAccess: false, htmlPages: false }
      expect(getUnapprovedPermissions({ ...none, htmlPages: true }, none)).to.deep.equal({ ...none, htmlPages: true })
      expect(getUnapprovedPermissions({ ...none, htmlPages: true }, { ...none, htmlPages: true })).to.be.null
      // Permissions approved before HTML pages existed have no htmlPages
      const { htmlPages, ...older } = none
      expect(getUnapprovedPermissions({ ...none, htmlPages: true }, older)).to.deep.equal({ ...none, htmlPages: true })
      expect(describePermissions({ ...none, htmlPages: true })).to.equal('show pages with its own HTML and scripts')
    })
  })

  describe('policy of the web app', () => {
    it('should keep frames in the web app on the server while plugins are on, because a page can navigate its own frame', () => {
      expect(getWebAppSecurityPolicy({ allowIframe: false, pluginsEnabled: true })).to.equal("frame-ancestors 'self'; frame-src 'self' blob: data:")
      expect(getWebAppSecurityPolicy({ allowIframe: true, pluginsEnabled: true })).to.equal("frame-src 'self' blob: data:")
    })

    it('should not change anything while plugins are off', () => {
      expect(getWebAppSecurityPolicy({ allowIframe: false, pluginsEnabled: false })).to.equal("frame-ancestors 'self'")
      expect(getWebAppSecurityPolicy({ allowIframe: true, pluginsEnabled: false })).to.be.null
    })
  })

  describe('headers of frame files', () => {
    it('should only let other sites around the frame when they can show the web app in a frame', () => {
      const policy = (allowIframe) => getFrameHeaders({ allowIframe })['Content-Security-Policy'].split('; ')
      expect(policy(false)).to.include("frame-ancestors 'self'")
      // Everything else stays, like the sandbox
      expect(policy(true)).to.deep.equal(policy(false).filter((directive) => !directive.startsWith('frame-ancestors')))
      expect(policy(true)[0]).to.equal('sandbox allow-scripts allow-forms')
      expect(getFrameHeaders({ allowIframe: true })['X-Content-Type-Options']).to.equal('nosniff')
    })
  })

  describe('frame tokens', () => {
    const now = Date.UTC(2026, 0, 1)
    const token = createFrameToken({ secret: SECRET, pluginId: PLUGIN_ID, pageName: 'chart', userId: 'user-1', now })

    it('should verify a token for the plugin it was made for', () => {
      expect(verifyFrameToken({ secret: SECRET, pluginId: PLUGIN_ID, token, now })).to.deep.equal({ userId: 'user-1', pageName: 'chart' })
    })

    it('should refuse tokens for another plugin, with another secret, changed, or expired', () => {
      expect(verifyFrameToken({ secret: SECRET, pluginId: '00000000-0000-4000-8000-000000000000', token, now })).to.be.null
      expect(verifyFrameToken({ secret: 'other secret', pluginId: PLUGIN_ID, token, now })).to.be.null
      const [payload, signature] = token.split('.')
      const otherUser = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), u: 'root-id' })).toString('base64url')
      expect(verifyFrameToken({ secret: SECRET, pluginId: PLUGIN_ID, token: `${otherUser}.${signature}`, now })).to.be.null
      expect(verifyFrameToken({ secret: SECRET, pluginId: PLUGIN_ID, token: `${payload}.${signature.slice(1)}`, now })).to.be.null
      expect(verifyFrameToken({ secret: SECRET, pluginId: PLUGIN_ID, token, now: now + FRAME_TOKEN_TTL_SECONDS * 1000 })).to.be.null
      for (const bad of [null, '', 'abc', 'a.b.c', 'x'.repeat(2000)]) {
        expect(verifyFrameToken({ secret: SECRET, pluginId: PLUGIN_ID, token: bad, now })).to.be.null
      }
    })
  })

  describe('files', () => {
    /** @type {string} */
    let tempDir
    /** @type {string} */
    let pluginPath
    /** @type {boolean} */
    let hasLink

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-frames-'))
      pluginPath = Path.join(tempDir, 'plugin')
      await fs.mkdir(Path.join(pluginPath, 'ui', 'nested'), { recursive: true })
      await fs.writeFile(Path.join(pluginPath, 'ui', 'chart.html'), '<p>chart</p>')
      await fs.writeFile(Path.join(pluginPath, 'ui', 'nested', 'app.js'), 'console.log(1)')
      await fs.writeFile(Path.join(pluginPath, 'ui', 'tool.exe'), 'binary')
      await fs.writeFile(Path.join(pluginPath, 'index.js'), 'module.exports = {}')
      await fs.writeFile(Path.join(tempDir, 'secret.html'), 'secret')
      hasLink = await symlinkFile(Path.join(tempDir, 'secret.html'), Path.join(pluginPath, 'ui', 'link.html'))
    })

    afterEach(async () => {
      await fs.rm(tempDir, { recursive: true, force: true })
    })

    it('should find files in the "ui" folder with their content type', async () => {
      expect(await resolveUiFile(pluginPath, 'chart.html')).to.deep.equal({ path: await fs.realpath(Path.join(pluginPath, 'ui', 'chart.html')), contentType: 'text/html; charset=utf-8' })
      expect((await resolveUiFile(pluginPath, 'nested/app.js')).contentType).to.equal('text/javascript; charset=utf-8')
    })

    it('should not find files outside the "ui" folder, folders, or files of other types', async () => {
      for (const filePath of ['../index.js', 'nested/../../index.js', '%2e%2e/index.js', 'nested', 'tool.exe', 'missing.html', '', null]) {
        expect(await resolveUiFile(pluginPath, filePath), String(filePath)).to.be.null
      }
    })

    it('should not find files through symlinks', async function () {
      if (!hasLink) this.skip()
      expect(await resolveUiFile(pluginPath, 'link.html')).to.be.null
    })

    it('should not find files when the "ui" folder is a symlink out of the plugin folder, unlike when the plugin folder is one', async () => {
      const linkedPlugin = Path.join(tempDir, 'linked')
      await symlinkFolder(pluginPath, linkedPlugin)
      expect(await resolveUiFile(linkedPlugin, 'chart.html')).to.not.be.null

      const outside = Path.join(tempDir, 'outside')
      await fs.rename(Path.join(pluginPath, 'ui'), outside)
      await symlinkFolder(outside, Path.join(pluginPath, 'ui'))
      expect(await resolveUiFile(pluginPath, 'chart.html')).to.be.null
    })

    it('should find the files the server adds to frames, and nothing else under "_abs/"', async () => {
      const appRoot = process.cwd()
      expect((await resolveSdkFile(appRoot, '_abs/frame.js')).contentType).to.equal('text/javascript; charset=utf-8')
      expect((await resolveSdkFile(appRoot, '_abs/style.css')).contentType).to.equal('text/css; charset=utf-8')
      expect(await resolveSdkFile(appRoot, '_abs/../package.json')).to.be.null
      expect(await resolveSdkFile(appRoot, '_abs/other.js')).to.be.null
    })

    it('should keep the frame files in the server folder, and in the single-file build', async () => {
      const appRoot = process.cwd()
      expect((await resolveSdkFile(appRoot, '_abs/frame.js')).path).to.equal(Path.join(appRoot, 'server', 'plugin-frame', 'frame.js'))
      const packageJson = JSON.parse(await fs.readFile(Path.join(appRoot, 'package.json'), 'utf8'))
      expect(packageJson.pkg.assets).to.include('server/plugin-frame/*')
    })
  })

  describe('serving pages', () => {
    /** @type {string} */
    let pluginsPath
    /** @type {http.Server} */
    let server
    /** @type {string} */
    let baseUrl
    let admin
    let reader
    let originalAppRoot
    let originalSecret

    const pages = [
      { name: 'chart', label: 'Chart', html: 'chart.html', access: 'admin' },
      { name: 'public', label: 'For everyone', html: 'public.html', access: 'user' },
      { name: 'blocks', label: 'Blocks', access: 'user' }
    ]

    async function writePlugin(manifestOverrides = {}, files = { 'chart.html': '<p>chart</p>', 'public.html': '<p>public</p>', 'app.js': 'console.log(1)' }) {
      const dir = Path.join(pluginsPath, 'frames')
      await fs.mkdir(Path.join(dir, 'ui'), { recursive: true })
      const manifest = { id: PLUGIN_ID, name: 'Frames', version: '1.0.0', apiVersion: 1, permissions: { fullAccess: true }, pages, ...manifestOverrides }
      await fs.writeFile(Path.join(dir, 'manifest.json'), JSON.stringify(manifest))
      await fs.writeFile(Path.join(dir, 'index.js'), 'module.exports.init = () => {}\nmodule.exports.onPage = async () => ({ blocks: [{ type: "text", text: "blocks" }] })')
      for (const [name, content] of Object.entries(files)) await fs.writeFile(Path.join(dir, 'ui', name), content)
      await Database.pluginModel.create({ id: PLUGIN_ID, name: 'Frames', version: '1.0.0', approvedHash: await hashPluginFolder(dir), isEnabled: true })
      return dir
    }

    const createUser = (username, type) => Database.userModel.create({ username, pash: 'hash', type, isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType(type), bookmarks: [], extraData: {} })

    /** @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string }>} */
    const get = (path) =>
      new Promise((resolve, reject) => {
        http
          .get(`${baseUrl}${path}`, (res) => {
            let body = ''
            res.on('data', (chunk) => (body += chunk))
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }))
          })
          .on('error', reject)
      })

    const frameUrl = async (user, pageName) => {
      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
      const { content } = await PluginManager.getPageContent(
        plugin,
        plugin.manifest.pages.find((p) => p.name === pageName),
        user
      )
      return content.blocks[0].url
    }

    beforeEach(async () => {
      global.ServerSettings = {}
      originalAppRoot = global.appRoot
      global.appRoot = process.cwd()
      originalSecret = TokenManager.TokenSecret
      TokenManager.TokenSecret = SECRET
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()
      pluginsPath = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-frames-'))
      for (const level of ['info', 'debug', 'warn', 'error']) sinon.stub(Logger, level)

      admin = await createUser('admin', 'admin')
      reader = await createUser('reader', 'user')

      const app = express()
      app.get('/plugin-frames/:pluginId/:token/*', PluginController.serveFrameFile.bind(PluginController))
      server = http.createServer(app)
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      baseUrl = `http://127.0.0.1:${server.address().port}`
    })

    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve))
      await PluginManager.init({ enabled: false })
      sinon.restore()
      await fs.rm(pluginsPath, { recursive: true, force: true })
      await Database.sequelize.close()
      global.appRoot = originalAppRoot
      TokenManager.TokenSecret = originalSecret
    })

    it('should send HTML pages as a frame block with a signed URL, without calling onPage', async () => {
      await writePlugin()
      await PluginManager.init({ pluginsPath, enabled: true })
      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('running')

      const { content } = await PluginManager.getPageContent(plugin, plugin.manifest.pages[0], admin)
      expect(content.title).to.be.null
      expect(content.blocks).to.have.length(1)
      expect(content.blocks[0].type).to.equal('frame')
      expect(content.blocks[0].url).to.match(new RegExp(`^/plugin-frames/${PLUGIN_ID}/[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+/chart\\.html$`))

      // Block pages still come from onPage
      expect((await PluginManager.getPageContent(plugin, plugin.manifest.pages[2], admin)).content.blocks[0].type).to.equal('text')

      // Clients see which pages are HTML pages, and that the server can send frames
      expect(PluginManager.getPluginsForUser(reader)[0].pages.map((p) => [p.name, p.type])).to.deep.equal([
        ['public', 'html'],
        ['blocks', 'blocks']
      ])
      expect(PluginManager.getCapabilities().pageBlockTypes).to.include('frame')
    })

    it('should serve the page and its files with the sandbox policy', async () => {
      await writePlugin()
      await PluginManager.init({ pluginsPath, enabled: true })
      const url = await frameUrl(admin, 'chart')

      const page = await get(url)
      expect(page.status).to.equal(200)
      expect(page.body).to.equal('<p>chart</p>')
      expect(page.headers['content-type']).to.equal('text/html; charset=utf-8')
      expect(page.headers['content-security-policy']).to.equal(FRAME_CONTENT_SECURITY_POLICY)
      expect(page.headers['content-security-policy']).to.match(/^sandbox allow-scripts allow-forms;/)
      expect(page.headers['content-security-policy']).to.include("connect-src 'none'")
      expect(page.headers['x-content-type-options']).to.equal('nosniff')
      expect(page.headers['referrer-policy']).to.equal('no-referrer')

      // Other files of the "ui" folder load with the same token, and so do the files the server adds
      const base = url.slice(0, url.lastIndexOf('/') + 1)
      const script = await get(`${base}app.js`)
      expect(script.status).to.equal(200)
      expect(script.headers['content-type']).to.equal('text/javascript; charset=utf-8')
      expect(script.headers['content-security-policy']).to.equal(FRAME_CONTENT_SECURITY_POLICY)
      const sdk = await get(`${base}_abs/frame.js`)
      expect(sdk.status).to.equal(200)
      expect(sdk.body).to.include('window.abs = api')
    })

    it('should not serve files to users who cannot open the page, or after the user is disabled', async () => {
      await writePlugin()
      await PluginManager.init({ pluginsPath, enabled: true })
      const plugin = PluginManager.getLoadedPlugin(PLUGIN_ID)

      // A token made for a reader for the admin page, as if the reader had made one
      const token = createFrameToken({ secret: SECRET, pluginId: PLUGIN_ID, pageName: 'chart', userId: reader.id })
      expect((await get(`/plugin-frames/${PLUGIN_ID}/${token}/chart.html`)).status).to.equal(404)

      const url = await frameUrl(admin, 'chart')
      expect((await get(url)).status).to.equal(200)
      admin.isActive = false
      await admin.save()
      expect((await get(url)).status).to.equal(404)

      // The reader can open the public page
      expect((await get(await frameUrl(reader, 'public'))).status).to.equal(200)
      // A token for a page without an HTML file is not accepted
      const blocksToken = createFrameToken({ secret: SECRET, pluginId: PLUGIN_ID, pageName: 'blocks', userId: reader.id })
      expect((await get(`/plugin-frames/${PLUGIN_ID}/${blocksToken}/public.html`)).status).to.equal(404)
      expect(plugin.status).to.equal('running')
    })

    it('should not serve files outside the "ui" folder, with a bad token, or when the plugin is stopped', async () => {
      const dir = await writePlugin()
      await PluginManager.init({ pluginsPath, enabled: true })
      const url = await frameUrl(admin, 'chart')
      const base = url.slice(0, url.lastIndexOf('/') + 1)

      for (const path of ['../manifest.json', '..%2Fmanifest.json', '%2e%2e/index.js', 'missing.html', '']) {
        expect((await get(`${base}${path}`)).status, path).to.equal(404)
      }
      expect((await get(url.replace(/\.[A-Za-z0-9_-]+\/chart\.html$/, '.AAAA/chart.html'))).status).to.equal(404)

      await PluginManager.disablePlugin(PLUGIN_ID)
      expect((await get(url)).status).to.equal(404)
      expect(dir).to.be.a('string')
    })

    it('should not load a plugin whose HTML page file is missing', async () => {
      await writePlugin({}, { 'public.html': '<p>public</p>' })
      await PluginManager.init({ pluginsPath, enabled: true })
      const [plugin] = PluginManager.plugins
      expect(plugin.status).to.equal('failed')
      expect(plugin.error).to.equal('The file of page "chart", ui/chart.html, was not found')
    })

    it('should send 404 when plugins are off', async () => {
      await writePlugin()
      await PluginManager.init({ pluginsPath, enabled: true })
      const url = await frameUrl(admin, 'chart')
      await PluginManager.init({ enabled: false })
      expect((await get(url)).status).to.equal(404)
    })
  })
})
