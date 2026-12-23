const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')
const { execFile } = require('child_process')
const ts = require('typescript')
const Ajv = require('ajv')
const semver = require('semver')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const ServerEvents = require('../../server/ServerEvents')
const PluginManager = require('../../server/managers/PluginManager')
const { version: serverVersion } = require('../../package.json')
const { EXTENSION_TARGETS, FORM_FIELD_TYPES, ACCOUNT_TYPES, ROUTE_METHODS, ROUTE_ACCESS, PAGE_ACCESS, SUPPORTED_API_VERSIONS, validatePluginManifest } = require('../../server/utils/pluginManifest')
const { PAGE_BLOCK_TYPES, PAGE_TEXT_STYLES, PAGE_BUTTON_STYLES } = require('../../server/utils/pluginResults')

// The plugin SDK is in the docs, next to the plugin docs
const DOCS_PATH = Path.resolve(process.cwd(), 'docs/plugins')
const SDK_PATH = Path.join(DOCS_PATH, 'sdk')
const TYPES_PATH = Path.join(SDK_PATH, 'audiobookshelf-plugin.d.ts')
const { createPluginTester, loadPlugin, EVENT_NAMES, HOOK_NAMES } = require(Path.join(SDK_PATH, 'plugin-test-kit.js'))
const { createPlugin, parseArgs, toDisplayName, toPackageName } = require(Path.join(DOCS_PATH, 'create-plugin.js'))

/**
 * Type-check JavaScript and TypeScript files as an editor does with the starter plugin's jsconfig.json
 *
 * @param {string[]} fileNames
 * @returns {string[]} the errors, as "file:line message"
 */
function typeCheck(fileNames) {
  const options = {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.Node10,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    types: ['node'],
    typeRoots: [Path.resolve(process.cwd(), 'node_modules/@types')],
    skipLibCheck: true
  }
  const program = ts.createProgram(fileNames, options)
  return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
    const where = diagnostic.file ? `${Path.basename(diagnostic.file.fileName)}:${diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line + 1}` : ''
    return `${where} ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`
  })
}

/** @param {string} prefix */
const makeTempDir = async (prefix) => fs.realpath(await fs.mkdtemp(Path.join(os.tmpdir(), prefix)))

/**
 * Run node. Tests run with --test-reporter=tap: from Node 23 the test runner prints its spec report by default, also when not on a terminal.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {Object} options
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
const runNode = (file, args, options) =>
  new Promise((resolve) => {
    execFile(process.execPath, [file, ...args], { timeout: 60000, ...options }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }))
  })

describe('Plugin SDK', () => {
  describe('types', () => {
    it('should type-check the test kit, the starter plugin and the example plugins', function () {
      this.timeout(60000)
      const files = [
        Path.join(SDK_PATH, 'plugin-test-kit.js'),
        Path.join(DOCS_PATH, 'create-plugin.js'),
        Path.join(DOCS_PATH, 'starter-plugin/index.js'),
        Path.join(DOCS_PATH, 'starter-plugin/test/plugin.test.js'),
        Path.join(DOCS_PATH, 'example-plugin/index.js'),
        Path.join(DOCS_PATH, 'example-metadata-provider/index.js'),
        Path.join(DOCS_PATH, 'example-discord-notifications/index.js'),
        Path.join(DOCS_PATH, 'example-discord-notifications/test/plugin.test.js'),
        Path.join(DOCS_PATH, 'example-progress-webhook/index.js'),
        Path.join(DOCS_PATH, 'example-progress-webhook/test/plugin.test.js')
      ]
      expect(typeCheck(files)).to.deep.equal([])
    })

    it('should report mistakes in plugin code', async function () {
      this.timeout(60000)
      const dir = await makeTempDir('abs-plugin-types-test-')
      try {
        const file = Path.join(dir, 'index.js')
        const typesPath = JSON.stringify(TYPES_PATH.slice(0, -'.d.ts'.length))
        await fs.writeFile(
          file,
          `// @ts-check
/** @typedef {import(${typesPath}).PluginHooks} Hooks */
/** @type {Hooks['onPage']} */
module.exports.onPage = async () => ({ blocks: [{ type: 'chart', points: [] }] })
/** @type {Hooks['onAction']} */
module.exports.onAction = async (context) => {
  await context.storage.put('key', 1)
  context.events.on('item.exploded', () => {})
  return { message: 1 }
}
`
        )
        const errors = typeCheck([file])
        expect(errors.join('\n')).to.include('"chart"').and.include("'put'").and.include('"item.exploded"')
        expect(errors.some((error) => error.startsWith('index.js:9') && error.includes('number'))).to.equal(true, errors.join('\n'))
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
    })

    it('should list the same targets, field types, events, hooks and page blocks as the server', async function () {
      this.timeout(60000)
      const dir = await makeTempDir('abs-plugin-types-test-')
      /** @param {readonly string[]} values */
      const record = (values) => `{ ${values.map((value) => `${JSON.stringify(value)}: true`).join(', ')} }`
      const source = (targets) => `import type * as Abs from ${JSON.stringify(TYPES_PATH.slice(0, -'.d.ts'.length))}
export const targets: Record<Abs.ExtensionTarget, true> = ${record(targets)}
export const fieldTypes: Record<Abs.FormFieldType, true> = ${record(FORM_FIELD_TYPES)}
export const formFieldTypes: Record<Abs.FormField['type'], true> = ${record(FORM_FIELD_TYPES)}
export const accountTypes: Record<Abs.AccountType, true> = ${record(ACCOUNT_TYPES)}
export const pageAccess: Record<Abs.Access, true> = ${record(PAGE_ACCESS)}
export const routeAccess: Record<Abs.Access, true> = ${record(ROUTE_ACCESS)}
export const methods: Record<Abs.RouteMethod, true> = ${record(ROUTE_METHODS)}
export const events: Record<Abs.ServerEventName, true> = ${record(ServerEvents.eventNames)}
export const hooks: Record<keyof Abs.PluginHooks, true> = ${record(PluginManager.hookNames)}
export const blocks: Record<Abs.PageBlock['type'], true> = ${record(PAGE_BLOCK_TYPES)}
export const textStyles: Record<NonNullable<Abs.TextBlock['style']>, true> = ${record(PAGE_TEXT_STYLES)}
export const buttonStyles: Record<NonNullable<Abs.PageAction['style']>, true> = ${record(PAGE_BUTTON_STYLES)}
`
      try {
        const file = Path.join(dir, 'match.ts')
        await fs.writeFile(file, source(EXTENSION_TARGETS))
        expect(typeCheck([file])).to.deep.equal([])

        // The check fails when a value is extra or missing
        await fs.writeFile(file, source([...EXTENSION_TARGETS, 'item.extra.actions']))
        expect(typeCheck([file]).join('\n')).to.include('item.extra.actions')
        await fs.writeFile(file, source(EXTENSION_TARGETS.slice(1)))
        expect(typeCheck([file]).join('\n')).to.include(EXTENSION_TARGETS[0])
      } finally {
        await fs.rm(dir, { recursive: true, force: true })
      }
    })
  })

  describe('manifest schema', () => {
    let validate
    before(async () => {
      const schema = JSON.parse(await fs.readFile(Path.join(SDK_PATH, 'manifest.schema.json'), 'utf8'))
      validate = new Ajv({ allErrors: true }).compile(schema)
    })

    const schemaErrors = (manifest) => (validate(manifest) ? [] : validate.errors.map((error) => `${error.dataPath} ${error.message}`))
    const baseManifest = () => ({ id: '4f0e7e0c-5b52-4c38-9a5f-2b8a1f0d6c11', name: 'Test', version: '1.0.0', apiVersion: 1 })

    it('should accept the manifests of the starter and example plugins', async () => {
      const folders = (await fs.readdir(DOCS_PATH, { withFileTypes: true })).filter((entry) => entry.isDirectory() && !['sdk', 'app-client'].includes(entry.name))
      expect(folders.map((folder) => folder.name)).to.include.members(['starter-plugin', 'example-plugin', 'example-metadata-provider', 'example-discord-notifications', 'example-progress-webhook'])
      for (const folder of folders) {
        const manifest = JSON.parse(await fs.readFile(Path.join(DOCS_PATH, folder.name, 'manifest.json'), 'utf8'))
        expect(schemaErrors(manifest), folder.name).to.deep.equal([])
        expect(validatePluginManifest(manifest).errors, folder.name).to.deep.equal([])
      }
    })

    it('should give the example plugins and the docs a server version that has plugins and includes this server', async () => {
      const files = ['README.md', 'repository.example.json']
      for (const entry of await fs.readdir(DOCS_PATH, { withFileTypes: true })) {
        if (entry.isDirectory() && !['sdk', 'app-client'].includes(entry.name)) files.push(Path.join(entry.name, 'manifest.json'))
      }
      let found = 0
      for (const file of files) {
        const text = await fs.readFile(Path.join(DOCS_PATH, file), 'utf8')
        for (const [, range] of text.matchAll(/"requiredServerVersion": "([^"]+)"/g)) {
          found++
          expect(semver.satisfies(serverVersion, range), `${file}: "${range}" with server ${serverVersion}`).to.be.true
          // Servers before v2.39.0 have no plugins
          expect(semver.satisfies('2.38.0', range), `${file}: "${range}" with server 2.38.0`).to.be.false
        }
      }
      expect(found).to.be.at.least(6)
    })

    it('should accept what the server accepts', () => {
      const cases = {
        'hosts in any case, with ports': (m) => {
          m.permissions = { network: ['API.Example.com:443', '*.example.org', 'example.net.', '[::1]:8080', '*', { configField: 'url' }], events: ['user.login'], libraryItems: true, users: false }
          m.config = { formFields: [{ name: 'url', type: 'text', label: 'URL' }] }
        },
        'lower case methods': (m) => {
          m.routes = [
            { method: 'get', path: '/items/:id' },
            { method: 'POST', path: '/', access: 'user' }
          ]
        },
        'versions with a prefix and a prerelease': (m) => {
          m.version = 'v1.2.3-beta.1'
          m.requiredServerVersion = '>=2.40.0 <3'
        },
        'empty and null optional values': (m) => {
          m.repositoryUrl = ''
          m.documentationUrl = null
          m.owner = null
          m.config = null
          m.permissions = null
        },
        'every field type': (m) => {
          m.config = {
            description: 'Settings',
            descriptionKey: 'ConfigDescription',
            formFields: [
              { type: 'section', label: 'Section', description: 'Grouped', showIf: null },
              { name: 'a', type: 'text', label: 'A', maxLength: 10, minLength: 1, pattern: 'a+', default: 'aa', placeholder: 'aaa', labelKey: 'LabelA' },
              { name: 'b', type: 'textarea', label: 'B', required: true },
              { name: 'c', type: 'password', label: 'C' },
              { name: 'd', type: 'number', label: 'D', min: 0, max: 5, default: 1 },
              { name: 'e', type: 'checkbox', label: 'E', default: true },
              { name: 'f', type: 'select', label: 'F', options: ['x', { value: 'y', label: 'Y', labelKey: 'LabelY' }], multiple: true, maxItems: 2, default: ['x'] },
              { name: 'g', type: 'library', label: 'G', multiple: true },
              { name: 'h', type: 'user', label: 'H' },
              { name: 'i', type: 'tags', label: 'I', maxItems: 5, default: ['t'], showIf: { field: 'e', equals: true } },
              { name: 'j', type: 'select', label: 'J', options: ['x', 'y'], showIf: { field: 'f', equals: ['x', 'y'] } }
            ]
          }
          m.userConfig = { formFields: [{ name: 'k', type: 'checkbox', label: 'K' }] }
        },
        'every extension target, pages, jobs and providers': (m) => {
          m.extensions = EXTENSION_TARGETS.map((target, index) => ({ name: `ext${index}`, target, label: 'Ext', ...(target === 'item.detail.panel' ? {} : { prompt: { message: 'Sure?', formFields: [{ name: 'x', type: 'text', label: 'X' }] } }), restrictToAccountTypes: ['admin', 'root'] }))
          m.pages = [{ name: 'report', label: 'Report', icon: 'bar_chart', access: 'user', labelKey: 'PageReport' }]
          m.jobs = [{ name: 'daily', label: 'Daily', schedule: '0 8 * * *', description: 'Every day' }]
          m.metadataProviders = [{ name: 'books', label: 'Books', mediaType: 'book' }]
          m.localization = { de: { PageReport: 'Bericht' }, 'pt-BR': { PageReport: 'Relatório' } }
        },
        'a plugin for API version 0': (m) => {
          delete m.apiVersion
          m.extensions = [{ name: 'a', target: 'item.detail.actions', label: 'A' }]
        }
      }
      for (const [name, change] of Object.entries(cases)) {
        const manifest = baseManifest()
        change(manifest)
        expect(validatePluginManifest(manifest).errors, name).to.deep.equal([])
        expect(schemaErrors(manifest), name).to.deep.equal([])
      }
    })

    it('should reject mistakes that the server rejects', () => {
      const cases = {
        'id that is not a UUID': (m) => (m.id = 'my-plugin'),
        'version that is not semver': (m) => (m.version = '1.0'),
        'empty name': (m) => (m.name = '  '),
        'unknown api version': (m) => (m.apiVersion = 2),
        'unknown extension target': (m) => (m.extensions = [{ name: 'a', target: 'item.nope', label: 'A' }]),
        'prompt on a panel': (m) => (m.extensions = [{ name: 'a', target: 'item.detail.panel', label: 'A', prompt: { message: 'x' } }]),
        'empty prompt': (m) => (m.extensions = [{ name: 'a', target: 'item.detail.actions', label: 'A', prompt: {} }]),
        'unknown account type': (m) => (m.extensions = [{ name: 'a', target: 'item.detail.actions', label: 'A', restrictToAccountTypes: ['owner'] }]),
        'user field in userConfig': (m) => (m.userConfig = { formFields: [{ name: 'u', type: 'user', label: 'U' }] }),
        'user field in a prompt': (m) => (m.extensions = [{ name: 'a', target: 'item.detail.actions', label: 'A', prompt: { formFields: [{ name: 'u', type: 'user', label: 'U' }] } }]),
        'maxLength on a number field': (m) => (m.config = { formFields: [{ name: 'n', type: 'number', label: 'N', maxLength: 5 }] }),
        'min on a text field': (m) => (m.config = { formFields: [{ name: 't', type: 'text', label: 'T', min: 5 }] }),
        'select without options': (m) => (m.config = { formFields: [{ name: 's', type: 'select', label: 'S' }] }),
        'field without a name': (m) => (m.config = { formFields: [{ type: 'text', label: 'T' }] }),
        'field without a label': (m) => (m.config = { formFields: [{ name: 't', type: 'text' }] }),
        'unknown field type': (m) => (m.config = { formFields: [{ name: 't', type: 'date', label: 'T' }] }),
        'default for a library field': (m) => (m.config = { formFields: [{ name: 'l', type: 'library', label: 'L', default: 'x' }] }),
        'default of the wrong type': (m) => (m.config = { formFields: [{ name: 'c', type: 'checkbox', label: 'C', default: 'yes' }] }),
        'multiple on a text field': (m) => (m.config = { formFields: [{ name: 't', type: 'text', label: 'T', multiple: true }] }),
        'maxItems without multiple': (m) => (m.config = { formFields: [{ name: 's', type: 'select', label: 'S', options: ['a'], maxItems: 3 }] }),
        'maxLength over the limit': (m) => (m.config = { formFields: [{ name: 't', type: 'text', label: 'T', maxLength: 200000 }] }),
        'unknown permission': (m) => (m.permissions = { files: true }),
        'url as a network host': (m) => (m.permissions = { network: ['https://api.example.com'] }),
        'unknown server event': (m) => (m.permissions = { events: ['item.exploded'] }),
        'permission that is not a boolean': (m) => (m.permissions = { users: 'yes' }),
        'permissions without api version 1': (m) => {
          delete m.apiVersion
          m.permissions = { users: true }
        },
        'routes without api version 1': (m) => {
          m.apiVersion = null
          m.routes = [{ method: 'GET', path: '/x' }]
        },
        'route path without a slash': (m) => (m.routes = [{ method: 'GET', path: 'x' }]),
        'unknown route method': (m) => (m.routes = [{ method: 'HEAD', path: '/x' }]),
        'job schedule without 5 fields': (m) => (m.jobs = [{ name: 'j', label: 'J', schedule: '* * *' }]),
        'unknown page access': (m) => (m.pages = [{ name: 'p', label: 'P', access: 'everyone' }]),
        'page icon that is not a name': (m) => (m.pages = [{ name: 'p', label: 'P', icon: 'Bar Chart' }]),
        'unknown metadata media type': (m) => (m.metadataProviders = [{ name: 'p', label: 'P', mediaType: 'podcast' }]),
        'invalid language code': (m) => (m.localization = { 'Deutsch!': { Label: 'x' } }),
        'invalid translation key': (m) => (m.localization = { de: { '1abc': 'x' } }),
        'repository url that is not http': (m) => (m.repositoryUrl = 'ftp://example.com'),
        'translation key with spaces': (m) => (m.descriptionKey = 'Plugin description')
      }
      for (const [name, change] of Object.entries(cases)) {
        const manifest = baseManifest()
        change(manifest)
        expect(validatePluginManifest(manifest).errors, `server: ${name}`).to.not.be.empty
        expect(schemaErrors(manifest), `schema: ${name}`).to.not.be.empty
      }
    })

    it('should list the same values as the server', async () => {
      const schema = JSON.parse(await fs.readFile(Path.join(SDK_PATH, 'manifest.schema.json'), 'utf8'))
      const { definitions, properties } = schema
      expect(definitions.extension.properties.target.enum).to.deep.equal(EXTENSION_TARGETS)
      expect(definitions.formField.properties.type.enum).to.deep.equal(FORM_FIELD_TYPES)
      expect(definitions.permissions.properties.events.items.enum).to.deep.equal([...ServerEvents.eventNames])
      expect(definitions.extension.properties.restrictToAccountTypes.items.enum).to.deep.equal(ACCOUNT_TYPES)
      expect(definitions.page.properties.access.enum).to.deep.equal(PAGE_ACCESS)
      expect(definitions.route.properties.access.enum).to.deep.equal(ROUTE_ACCESS)
      expect(definitions.route.properties.method.enum.filter((method) => method === method.toUpperCase())).to.deep.equal(ROUTE_METHODS)
      expect(properties.apiVersion.enum.filter((version) => version !== null)).to.deep.equal(SUPPORTED_API_VERSIONS)
    })
  })

  describe('test kit', () => {
    let pluginDir

    const MANIFEST = {
      id: '7c2d4e6f-8a9b-4c1d-9e2f-3a4b5c6d7e8f',
      name: 'Kit Test',
      version: '1.2.3',
      apiVersion: 1,
      permissions: { events: ['mediaProgress.finished'], libraryItems: true },
      config: {
        formFields: [
          { name: 'greeting', type: 'text', label: 'Greeting', default: 'Hello' },
          { name: 'loud', type: 'checkbox', label: 'Loud' },
          { name: 'tags', type: 'tags', label: 'Tags' }
        ]
      },
      userConfig: { formFields: [{ name: 'nickname', type: 'text', label: 'Nickname' }] },
      extensions: [{ name: 'greet', target: 'item.detail.actions', label: 'Greet' }],
      jobs: [{ name: 'count', label: 'Count', schedule: '0 * * * *' }]
    }

    const INDEX_JS = `
module.exports.init = async (context) => {
  context.log.info('started', { version: context.plugin.version })
  context.events.on('mediaProgress.finished', async ({ mediaProgress }) => {
    if (mediaProgress.userId === 'boom') throw new Error('handler exploded')
    const item = await context.libraryItems.get(mediaProgress.libraryItemId)
    await context.storage.set('finished', [...(context.storage.get('finished') || []), item ? item.media.metadata.title : null])
  })
}
module.exports.shutdown = async (context) => context.log.info('stopped')
module.exports.onAction = async (context, actionName, target, data) => {
  const { greeting, loud } = context.getConfig()
  const name = context.userConfig.nickname || context.user.username
  await context.userStorage.set('greeted', (context.userStorage.get('greeted') || 0) + 1)
  const text = greeting + ', ' + name + ' (' + target + ', ' + JSON.stringify(data) + ')'
  return { message: loud ? text.toUpperCase() : text, when: new Date(0), skip: undefined }
}
module.exports.onJob = async (context, jobName) => {
  if (jobName === 'hang') return new Promise(() => context.signal.addEventListener('abort', () => context.storage.set('aborted', true)))
  if (jobName === 'users') return { message: JSON.stringify(await context.users.get('u1')) }
  if (jobName === 'internals') return { message: typeof context.internals }
  if (jobName === 'storage') {
    await context.storage.set('fn', () => {})
  }
  if (jobName === 'event') context.events.on('user.login', () => {})
  if (jobName === 'bigint') return { value: 1n }
  return { message: 'ran ' + jobName }
}
module.exports.onConfigSave = async (context, config) => (config.greeting === 'Bad' ? { error: 'Greeting not allowed' } : { message: 'Saved ' + config.greeting })
module.exports.onUserConfigSave = async (context, values) => ({ message: (context.userConfig.nickname || '-') + ' -> ' + values.nickname })
`

    beforeEach(async () => {
      pluginDir = await makeTempDir('abs-plugin-kit-test-')
      await fs.writeFile(Path.join(pluginDir, 'manifest.json'), JSON.stringify(MANIFEST))
      await fs.writeFile(Path.join(pluginDir, 'index.js'), INDEX_JS)
    })

    afterEach(async () => {
      await fs.rm(pluginDir, { recursive: true, force: true })
    })

    it('should list the server events and hooks of the server', () => {
      expect(EVENT_NAMES).to.deep.equal([...ServerEvents.eventNames])
      expect(HOOK_NAMES).to.deep.equal(PluginManager.hookNames)
    })

    it('should run hooks with the plugin API, copying values as JSON', async () => {
      const alice = { id: 'u1', username: 'alice', type: 'user' }
      const tester = createPluginTester(pluginDir, { users: [{ ...alice, config: { nickname: 'Al' } }] })
      await tester.start()
      expect(tester.isRunning).to.equal(true)
      expect(tester.logs).to.deep.equal([{ level: 'info', message: "started { version: '1.2.3' }" }])
      expect(tester.config).to.deep.equal({ greeting: 'Hello', loud: false, tags: [] })

      const result = await tester.run('onAction', { user: 'u1', libraryItem: null }, 'greet', 'item.detail.actions', { x: 1 })
      expect(result).to.deep.equal({ message: 'Hello, Al (item.detail.actions, {"x":1})', when: '1970-01-01T00:00:00.000Z' })
      // A user that is not in the options
      const bob = { id: 'u2', username: 'bob', type: 'admin' }
      expect(await tester.run('onAction', { user: bob }, 'greet', 'item.card.actions', {})).to.have.property('message', 'Hello, bob (item.card.actions, {})')
      expect(tester.getUserStorage('u1')).to.deep.equal({ greeted: 1 })
      expect(tester.getUserStorage('u2')).to.deep.equal({ greeted: 1 })

      await tester.stop()
      expect(tester.isRunning).to.equal(false)
      expect(tester.logs.map((log) => log.message)).to.include('stopped')
    })

    it('should deliver server events to the handlers of the plugin', async () => {
      const tester = createPluginTester(pluginDir, { libraryItems: [{ id: 'li1', mediaType: 'book', media: { metadata: { title: 'Dune' } } }] })
      await tester.start()
      expect(tester.handlerCount('mediaProgress.finished')).to.equal(1)

      expect(await tester.emit('mediaProgress.finished', { mediaProgress: { userId: 'u1', libraryItemId: 'li1' } })).to.deep.equal({ handlers: 1, errors: [] })
      await tester.emit('mediaProgress.finished', { mediaProgress: { userId: 'u1', libraryItemId: 'missing' } })
      expect(tester.storage).to.deep.equal({ finished: ['Dune', null] })

      const { errors } = await tester.emit('mediaProgress.finished', { mediaProgress: { userId: 'boom' } })
      expect(errors.map((error) => error.message)).to.deep.equal(['handler exploded'])
      expect(tester.logs.at(-1).level).to.equal('error')
      expect(await tester.emit('user.login', { user: {} })).to.deep.equal({ handlers: 0, errors: [] })
      try {
        await tester.emit('user.loggedIn', {})
        expect.fail('should have thrown')
      } catch (error) {
        expect(error.message).to.include('Unknown server event')
      }

      await tester.stop()
      expect(tester.handlerCount('mediaProgress.finished')).to.equal(0)
    })

    it('should tell the plugin what users can see and do', async () => {
      await fs.writeFile(
        Path.join(pluginDir, 'index.js'),
        INDEX_JS.replace(
          /module\.exports\.onAction = [^]*?\n}\n/,
          () => `module.exports.onAction = async (context) => {
  const get = async (options) => !!(await context.libraryItems.get('li1', options))
  return { permissions: context.user.permissions, all: await get(), user: await get({ userId: context.user.id }), missing: await get({ userId: undefined }) }
}
`
        )
      )
      const tester = createPluginTester(pluginDir, {
        libraryItems: [{ id: 'li1' }],
        users: [
          { id: 'u1', username: 'alice', type: 'admin', permissions: { update: false } },
          { id: 'u2', username: 'bob', type: 'user', hiddenLibraryItemIds: ['li1'] }
        ]
      })
      await tester.start()
      expect(await tester.run('onAction', { user: 'u1' })).to.deep.equal({ permissions: { update: false, delete: false, download: true, upload: true }, all: true, user: true, missing: false })
      expect(await tester.run('onAction', { user: 'u2' })).to.deep.equal({ permissions: { update: false, delete: false, download: true, upload: false }, all: true, user: false, missing: false })
      await tester.stop()
    })

    it('should check permissions and values like the server', async () => {
      const tester = createPluginTester(pluginDir, { users: [{ id: 'u1', username: 'alice', type: 'user' }] })
      await tester.start()
      // No "users" permission
      await expectRejection(tester.run('onJob', {}, 'users'), 'The plugin needs the "users" permission for this')
      await expectRejection(tester.run('onJob', {}, 'internals'), '"fullAccess" permission')
      await expectRejection(tester.run('onJob', {}, 'storage'), 'value must be JSON')
      // Not in permissions.events
      await expectRejection(tester.run('onJob', {}, 'event'), 'add it to "permissions.events"')
      await expectRejection(tester.run('onJob', {}, 'bigint'), 'What onJob returned is not JSON')
      await expectRejection(tester.run('onPanel', {}, 'x'), 'The plugin has no onPanel hook')
      await expectRejection(tester.run('onSomething'), 'Unknown hook')
      await tester.stop()

      await expectRejection(tester.run('onJob', {}, 'count'), 'Call start() before running hooks')

      // Full access includes every other permission
      const withPermissions = createPluginTester({ ...loadPlugin(pluginDir), manifest: { ...MANIFEST, permissions: { fullAccess: true } } }, { users: [{ id: 'u1', username: 'alice', type: 'user' }], internals: { Database: {} } })
      await withPermissions.start()
      expect(await withPermissions.run('onJob', {}, 'users')).to.deep.equal({ message: '{"id":"u1","username":"alice","type":"user","isActive":true}' })
      expect(await withPermissions.run('onJob', {}, 'internals')).to.deep.equal({ message: 'object' })
      await withPermissions.stop()
    })

    it('should abort context.signal when a hook takes too long, and when the plugin stops', async () => {
      const tester = createPluginTester(pluginDir, { timeoutMs: 50 })
      await tester.start()
      await expectRejection(tester.run('onJob', {}, 'hang'), 'onJob timed out after 50 ms')
      expect(tester.storage).to.deep.equal({ aborted: true })
      await tester.stop()
    })

    it('should save settings through onConfigSave and onUserConfigSave', async () => {
      const tester = createPluginTester(pluginDir, { config: { loud: true } })
      // Before the plugin starts, settings are saved without the hook
      expect(await tester.saveConfig({ greeting: 'Hey' })).to.deep.equal({ success: true, message: null })
      await tester.start()
      expect(await tester.saveConfig({ greeting: 'Bad' })).to.deep.equal({ success: false, message: 'Greeting not allowed' })
      expect(tester.config.greeting).to.equal('Hey')
      expect(await tester.saveConfig({ greeting: 'Hi' })).to.deep.equal({ success: true, message: 'Saved Hi' })
      expect(tester.config).to.deep.equal({ greeting: 'Hi', loud: true, tags: [] })

      const alice = { id: 'u1', username: 'alice', type: 'user' }
      expect(await tester.saveUserConfig(alice, { nickname: 'Al' })).to.deep.equal({ success: true, message: '- -> Al' })
      expect(await tester.saveUserConfig('u1', { nickname: 'Ali' })).to.deep.equal({ success: true, message: 'Al -> Ali' })
      expect(await tester.run('onAction', { user: 'u1' }, 'greet', 'item.detail.actions', {})).to.have.property('message', 'HI, ALI (ITEM.DETAIL.ACTIONS, {})')
      await tester.stop()
    })

    it('should check the plugin when it loads it', async () => {
      const writeManifest = (changes) => fs.writeFile(Path.join(pluginDir, 'manifest.json'), JSON.stringify({ ...MANIFEST, ...changes }))
      await writeManifest({ pages: [{ name: 'p', label: 'P' }] })
      expect(() => loadPlugin(pluginDir)).to.throw('index.js must export an "onPage" function when the manifest has pages')
      await writeManifest({ apiVersion: undefined })
      expect(() => loadPlugin(pluginDir)).to.throw('"apiVersion": 1')
      await writeManifest({ id: 'kit-test' })
      expect(() => loadPlugin(pluginDir)).to.throw('"id" in manifest.json must be a UUID')
      await fs.writeFile(Path.join(pluginDir, 'manifest.json'), '{ "id": ')
      expect(() => loadPlugin(pluginDir)).to.throw('manifest.json is not valid JSON')
      await writeManifest({})
      await fs.writeFile(Path.join(pluginDir, 'index.js'), 'module.exports.onAction = () => {}')
      expect(() => loadPlugin(pluginDir)).to.throw('index.js must export an "init" function')
      // index.js is loaded again each time
      await fs.writeFile(Path.join(pluginDir, 'index.js'), INDEX_JS)
      expect(loadPlugin(pluginDir).hooks).to.have.keys(['init', 'shutdown', 'onAction', 'onJob', 'onConfigSave', 'onUserConfigSave'])
    })

    it('should keep storage rules of the server', async () => {
      const tester = createPluginTester(pluginDir)
      await tester.start()
      const context = tester.createContext({ user: { id: 'u9', username: 'zed', type: 'guest' } })
      await expectRejection(
        Promise.resolve().then(() => context.storage.set('', 1)),
        'storage key must be a string of 1 to 200 characters'
      )
      await expectRejection(context.storage.set('big', 'x'.repeat(1024 * 1024)), 'Plugin storage cannot be bigger than')
      await context.storage.set('list', [1, 2])
      const list = context.storage.get('list')
      list.push(3)
      expect(context.storage.get('list')).to.deep.equal([1, 2])
      await context.storage.set('list', undefined)
      expect(context.storage.getAll()).to.deep.equal({})
      await context.userStorage.set('a', { b: 1 })
      expect(tester.getUserStorage('u9')).to.deep.equal({ a: { b: 1 } })
      expect(await (await context.users.storage('u9')).get('a')).to.deep.equal({ b: 1 })
      expect(await context.users.getConfig('u9')).to.deep.equal({ nickname: '' })
      await context.storage.set('__proto__', { a: 1 })
      expect(context.storage.getAll()).to.have.own.property('__proto__')
      await context.storage.delete('__proto__')
      expect(context.storage.getAll()).to.deep.equal({})
      expect(await context.users.getConfig('nobody')).to.equal(null)
      await expectRejection(context.users.storage('nobody'), 'User "nobody" not found')
      expect(context.plugin).to.include({ id: MANIFEST.id, name: 'Kit Test', version: '1.2.3', isDev: true, path: pluginDir })
      const dataPath = context.plugin.dataPath
      expect((await fs.stat(dataPath)).isDirectory()).to.equal(true)
      await tester.stop()
      expect(await fs.stat(dataPath).catch(() => null)).to.equal(null)
    })

    it('should show the lost writes that the server would have, and not lose any with update', async () => {
      const tester = createPluginTester(pluginDir)
      await tester.start()
      const context = tester.createContext({ user: { id: 'u9', username: 'zed', type: 'guest' } })
      for (const storage of [context.storage, context.userStorage, await context.users.storage('u9')]) {
        const add = (item) => storage.set('list', [...(storage.get('list') || []), item])
        const adding = Promise.all([add(1), add(2), add(3)])
        expect(storage.get('list')).to.equal(undefined)
        await adding
        expect(storage.get('list')).to.deep.equal([3])

        await Promise.all([4, 5, 6].map((item) => storage.update('list', (list = []) => [...list, item])))
        expect(storage.get('list')).to.deep.equal([3, 4, 5, 6])
        await expectRejection(
          storage.update('list', async () => []),
          'cannot be async'
        )
        await storage.update('list', () => undefined)
        expect(storage.get('list')).to.equal(undefined)
      }

      // Each storage of a user is as it was when it was opened, until it writes
      const other = await context.users.storage('u9')
      await context.userStorage.set('a', 1)
      expect(other.get('a')).to.equal(undefined)
      await other.update('a', (a = 0) => a + 1)
      expect(other.get('a')).to.equal(2)
      await tester.stop()
    })

    /**
     * @param {Promise<any>} promise
     * @param {string} message part of the error message
     */
    async function expectRejection(promise, message) {
      try {
        await promise
      } catch (error) {
        expect(error.message).to.include(message)
        return
      }
      expect.fail(`should have been rejected with "${message}"`)
    }
  })

  describe('example plugins', () => {
    for (const example of ['starter-plugin', 'example-discord-notifications', 'example-progress-webhook']) {
      it(`should pass the tests of ${example}`, async function () {
        this.timeout(60000)
        const result = await runNode('--test-reporter=tap', ['--test'], { cwd: Path.join(DOCS_PATH, example) })
        expect(result.code, result.stdout + result.stderr).to.equal(0)
        expect(result.stdout)
          .to.match(/# fail 0/)
          .and.not.match(/# pass 0\b/)
      })
    }
  })

  describe('create-plugin', () => {
    let dir

    beforeEach(async () => {
      dir = await makeTempDir('abs-create-plugin-test-')
    })

    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true })
    })

    it('should make names from the folder name', () => {
      expect(toDisplayName('my-cool_plugin')).to.equal('My Cool Plugin')
      expect(toDisplayName('---')).to.equal('My Plugin')
      expect(toPackageName('My Cool Plugin!')).to.equal('my-cool-plugin')
      expect(toPackageName('...')).to.equal('audiobookshelf-plugin')
      expect(parseArgs(['out', '--name', 'Nice'])).to.deep.equal({ folder: 'out', name: 'Nice', help: false })
      expect(parseArgs(['--name=Nice', 'out'])).to.deep.equal({ folder: 'out', name: 'Nice', help: false })
      expect(() => parseArgs(['out', '--force'])).to.throw('Unknown option --force')
    })

    it('should create a plugin with its own id, a copy of the SDK and tests that pass', async function () {
      this.timeout(120000)
      const result = await runNode(Path.join(DOCS_PATH, 'create-plugin.js'), [Path.join(dir, 'my-plugin'), '--name', 'My Plugin'], { cwd: dir })
      expect(result.code, result.stderr).to.equal(0)
      expect(result.stdout).to.include('Created "My Plugin"')

      const pluginPath = Path.join(dir, 'my-plugin')
      const manifest = JSON.parse(await fs.readFile(Path.join(pluginPath, 'manifest.json'), 'utf8'))
      expect(manifest.id)
        .to.match(/^[0-9a-f-]{36}$/)
        .and.not.equal('00000000-0000-4000-8000-000000000000')
      expect(manifest).to.include({ name: 'My Plugin', $schema: './sdk/manifest.schema.json' })
      expect(validatePluginManifest(manifest).errors).to.deep.equal([])
      expect(JSON.parse(await fs.readFile(Path.join(pluginPath, 'package.json'), 'utf8')).name).to.equal('my-plugin')
      for (const file of ['audiobookshelf-plugin.d.ts', 'manifest.schema.json', 'plugin-test-kit.js']) {
        expect(await fs.readFile(Path.join(pluginPath, 'sdk', file), 'utf8')).to.equal(await fs.readFile(Path.join(SDK_PATH, file), 'utf8'))
      }
      // The plugin uses its own copy of the SDK
      expect(await fs.readFile(Path.join(pluginPath, 'index.js'), 'utf8')).to.include("import('./sdk/audiobookshelf-plugin')")
      expect(await fs.readFile(Path.join(pluginPath, 'test/plugin.test.js'), 'utf8')).to.include("require('../sdk/plugin-test-kit')")
      expect(typeCheck([Path.join(pluginPath, 'index.js'), Path.join(pluginPath, 'test/plugin.test.js')])).to.deep.equal([])

      const tests = await runNode('--test-reporter=tap', ['--test'], { cwd: pluginPath })
      expect(tests.code, tests.stdout + tests.stderr).to.equal(0)
      expect(tests.stdout).to.match(/# pass 2/)

      // Not into a folder with files
      const again = await runNode(Path.join(DOCS_PATH, 'create-plugin.js'), [pluginPath], { cwd: dir })
      expect(again.code).to.equal(1)
      expect(again.stderr).to.include('already exists and is not an empty folder')
    })

    it('should create a plugin whose tests pass with any name', async function () {
      this.timeout(120000)
      for (const [i, name] of ["Reader's Plugin", 'Back\\slash', 'Cash $& Carry', "Dollar $' Quote", 'Say "Hi" `Now`'].entries()) {
        const { path, manifest } = createPlugin(Path.join(dir, `plugin-${i}`), { name })
        expect(manifest.name).to.equal(name)
        const tests = await runNode('--test-reporter=tap', ['--test'], { cwd: path })
        expect(tests.code, `${name}: ${tests.stdout}${tests.stderr}`).to.equal(0)
        expect(tests.stdout).to.match(/# pass 2/)
      }
    })

    it('should create a plugin that runs on the server', async function () {
      this.timeout(30000)
      global.ServerSettings = {}
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()
      sinon.stub(Logger, 'info')
      sinon.stub(Logger, 'debug')
      sinon.stub(Logger, 'warn')
      sinon.stub(Logger, 'error')
      try {
        const user = await Database.userModel.create({ username: 'reader', pash: 'hash', type: 'user', isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType('user'), bookmarks: [], extraData: {} })
        const { manifest } = createPlugin(Path.join(dir, 'dev', 'hello'))
        const pluginsPath = Path.join(dir, 'plugins')
        await fs.mkdir(pluginsPath)
        await PluginManager.init({ pluginsPath, devPluginsPath: Path.join(dir, 'dev'), enabled: true, watchDevPlugins: false })

        const plugin = PluginManager.getPlugin(manifest.id)
        expect(plugin.status, plugin.error).to.equal('running')
        expect(plugin.isDev).to.equal(true)
        const result = await PluginManager.runAction(plugin, PluginManager.getExtension(plugin, 'sayHello'), { user, libraryItem: null }, {})
        expect(result).to.deep.equal({ success: true, message: 'Hello, reader! You said hello to "this item" (1 times so far).' })
        expect(PluginManager.logs.get(manifest.id).map((entry) => entry.message)).to.include('Hello v0.1.0 started')
      } finally {
        await PluginManager.init({ enabled: false })
        sinon.restore()
        await Database.sequelize.close()
      }
    })
  })
})
