const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')
const http = require('http')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const ServerEvents = require('../../../server/ServerEvents')
const PluginManager = require('../../../server/managers/PluginManager')
const { hashPluginFolder } = require('../../../server/utils/pluginFiles')

const PLUGIN_ID = '5d1c3b7a-2e4f-4a6b-8c9d-0e1f2a3b4c5d'

/**
 * index.js of the test plugin. It runs in its own process, so it reports back through
 * its storage and through what its hooks return. onAction runs ops[data.op](context, data.arg)
 * and returns the result as JSON in the message. Ops whose name starts with "raw" return their value as is.
 */
const PROCESS_PLUGIN_INDEX = `
const fs = require('fs')
const net = require('net')
const dgram = require('dgram')
const Path = require('path')

const attempt = async (fn) => {
  try {
    const value = await fn()
    return { ok: true, value: value === undefined ? null : value }
  } catch (error) {
    return { ok: false, code: error.code || (error.cause && error.cause.code) || null, message: error.message }
  }
}

// Inject a raw protocol message straight onto the message channel (fd 4), framed like pluginProcess.js.
// A plugin can reach the channel but the server still validates everything it receives.
const sendRaw = (message) => {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32BE(body.length, 0)
  fs.writeSync(4, Buffer.concat([header, body]))
}

const ops = {
  echo: (context, arg) => ({ arg, user: context.user, userConfig: context.userConfig, libraryItem: context.libraryItem, hasSignal: context.signal instanceof AbortSignal }),
  pid: () => process.pid,
  config: (context) => context.getConfig(),
  fetch: (context, url) => attempt(async () => (await fetch(url)).text()),
  listen: () => attempt(() => net.createServer().listen(0)),
  udp: () => attempt(() => dgram.createSocket('udp4').send('x', 9, '127.0.0.1')),
  unixSocket: () => attempt(() => new Promise((resolve, reject) => net.connect('/tmp/abs-plugin-test.sock').on('connect', resolve).on('error', reject))),
  writeFile: (context, path) => attempt(() => fs.writeFileSync(path === 'data' ? Path.join(context.plugin.dataPath, 'file.txt') : path, 'x')),
  readFile: (context, path) => attempt(() => fs.readFileSync(path, 'utf8').length),
  spawn: () => attempt(() => require('child_process').execFileSync(process.execPath, ['-e', '1'])),
  worker: () => attempt(() => new (require('worker_threads').Worker)('1', { eval: true })),
  users: (context, id) => attempt(() => context.users.get(id)),
  userConfig: (context, id) => attempt(() => context.users.getConfig(id)),
  libraryItems: (context, id) => attempt(() => context.libraryItems.get(id)),
  otherUserStorage: (context, id) => attempt(async () => {
    const storage = await context.users.storage(id)
    await storage.set('visits', (storage.get('visits') || 0) + 1)
    return storage.getAll()
  }),
  userStorage: async (context) => {
    await context.userStorage.set('count', (context.userStorage.get('count') || 0) + 1)
    return context.userStorage.get('count')
  },
  storageKey: (context, key) => attempt(() => context.storage.set(key, 1)),
  storageValue: (context) => attempt(() => context.storage.set('fn', () => {})),
  internals: (context) => attempt(() => context.internals),
  throw: () => {
    throw new Error('action exploded')
  },
  hang: (context) =>
    new Promise(() => {
      context.signal.addEventListener('abort', () => context.storage.set('aborted', String(context.signal.reason && context.signal.reason.message)))
    }),
  exit: () => process.exit(3),
  crashLater: () => {
    setTimeout(() => {
      throw new Error('background exploded')
    }, 5)
    return 'ok'
  },
  rejectLater: () => {
    Promise.reject(new Error('unhandled rejection'))
    return 'ok'
  },
  busy: () => {
    while (true) {}
  },
  rawNotJson: () => ({ message: 'x', big: 10n }),
  rawMessage: (context, arg) => ({ message: arg }),
  rawError: (context, arg) => ({ error: arg }),
  subscribeRaw: (context, name) => {
    sendRaw({ type: 'subscribe', name })
    return 'sent'
  },
  apiRaw: (context, method) => {
    sendRaw({ type: 'api', id: 1e9, method, args: {} })
    return 'sent'
  },
  log: (context, text) => {
    context.log.warn(text, { n: 1 })
    console.log('stdout ' + text)
    console.error('stderr ' + text)
    return 'logged'
  },
  signalParent: () => attempt(() => process.kill(process.ppid, 'SIGUSR1')),
  debugParent: () => attempt(() => process._debugProcess(process.ppid)),
  killParent: () => attempt(() => process.kill(process.ppid, 'SIGKILL')),
  // The allowlist bypass: element 0 names an allowed target, but net reads host/port off the array itself
  connectArray: (context, arg) =>
    attempt(() => {
      const [decoyPort, realPort] = String(arg).split(',').map(Number)
      const args = [{ host: '127.0.0.1', port: decoyPort }]
      args.host = '127.0.0.1'
      args.port = realPort
      return new Promise((resolve, reject) => {
        const socket = net.connect(args)
        socket.on('connect', () => {
          socket.destroy()
          resolve('connected')
        })
        socket.on('error', reject)
      })
    }),
  connectLookup: (context, arg) =>
    attempt(
      () =>
        new Promise((resolve, reject) => {
          const socket = net.connect({ host: '127.0.0.1', port: Number(arg), lookup: (hostname, options, cb) => cb(null, '127.0.0.1', 4) })
          socket.on('connect', () => {
            socket.destroy()
            resolve('connected')
          })
          socket.on('error', reject)
        })
    ),
  // host/port as getters: allowed on the first read (what the guard sees), blocked after (what net would read)
  connectGetter: (context, arg) => {
    const [allowedPort, blockedPort] = String(arg).split(',').map(Number)
    let portReads = 0
    return attempt(
      () =>
        new Promise((resolve, reject) => {
          const options = {
            get host() {
              return '127.0.0.1'
            },
            get port() {
              portReads += 1
              return portReads <= 1 ? allowedPort : blockedPort
            }
          }
          const socket = net.connect(options)
          socket.on('connect', () => {
            const port = socket.remotePort
            socket.destroy()
            resolve('connected:' + port)
          })
          socket.on('error', reject)
        })
    )
  },
  // Raw bytes to the ipc fd (3): without the fix this crashes the server's ipc parser
  writeIpc: () => {
    try {
      require('fs').writeSync(3, '{ not json')
    } catch (error) {
      return 'write failed: ' + error.code
    }
    return 'wrote'
  },
  // Raw bytes to the message channel (fd 4): the server must drop this plugin, not crash
  writeChannel: () => {
    try {
      require('fs').writeSync(4, '{ not json')
    } catch (error) {
      return 'write failed: ' + error.code
    }
    return 'wrote'
  }
}

module.exports.init = async (context) => {
  let internals
  try {
    internals = context.internals
  } catch (error) {
    internals = error.message
  }
  const subscribeErrors = []
  for (const name of ['user.login', 'libraryItem.added']) {
    try {
      context.events.on(name, (payload) => context.storage.set('event:' + name, payload))
    } catch (error) {
      subscribeErrors.push(error.message)
    }
  }
  const behavior = context.getConfig().initBehavior
  if (behavior === 'exit') process.exit(1)
  if (behavior === 'hang') {
    await context.storage.set('hangingPid', process.pid)
    await new Promise(() => {})
  }
  await context.storage.set('init', {
    pid: process.pid,
    plugin: context.plugin,
    cwd: process.cwd(),
    env: process.env,
    execArgv: process.execArgv,
    internals,
    subscribeErrors,
    keys: Object.keys(context).sort(),
    starts: ((context.storage.get('init') || {}).starts || 0) + 1
  })
}

module.exports.shutdown = async (context) => {
  await context.storage.set('shutdownAt', Date.now())
}

module.exports.onAction = async (context, actionName, target, data) => {
  const op = ops[data.op]
  if (data.op.startsWith('raw')) return op(context, data.arg)
  return { message: JSON.stringify(await op(context, data.arg)) }
}

module.exports.onConfigSave = async (context, config) => {
  if (config.initBehavior === 'reject') return { error: 'Rejected by the plugin' }
}

module.exports.onPage = async (context, pageName, request) => {
  if (pageName === 'broken') return { blocks: [{ type: 'unknown' }] }
  const reports = context.storage.get('reports') || [{ id: 'r1', title: 'First' }, { id: 'r2', title: 'Second' }]
  return {
    title: pageName === 'mine' ? 'Your reports' : 'Reports',
    blocks: [
      { type: 'heading', text: 'Reports' },
      { type: 'text', text: 'Language: ' + request.language, style: 'muted' },
      { type: 'stats', items: [{ label: 'Open', value: reports.length }] },
      { type: 'table', columns: [{ key: 'title', label: 'Title' }], rows: reports, rowActions: [{ name: 'dismiss', label: 'Dismiss', style: 'error', confirm: 'Dismiss it?' }] },
      { type: 'form', name: 'add', submitLabel: 'Add', formFields: [{ name: 'title', type: 'text', label: 'Title', required: true, maxLength: 20 }] },
      { type: 'buttons', buttons: [{ name: 'clear', label: 'Clear all', data: { all: true } }] },
      { type: 'links', links: [{ label: 'Docs', url: 'https://example.com/docs' }] }
    ]
  }
}

module.exports.onPageAction = async (context, pageName, action, data) => {
  const reports = context.storage.get('reports') || [{ id: 'r1', title: 'First' }, { id: 'r2', title: 'Second' }]
  await context.storage.set('lastPageAction', { pageName, action, data, user: context.user })
  if (action === 'dismiss') await context.storage.set('reports', reports.filter((r) => r.id !== data.rowId))
  if (action === 'add') await context.storage.set('reports', [...reports, { id: 'r' + (reports.length + 1), title: data.title }])
  if (action === 'clear') await context.storage.set('reports', [])
  return { message: action + ' done' }
}
`

function processManifest(overrides = {}) {
  return {
    id: PLUGIN_ID,
    name: 'proc',
    version: '1.0.0',
    apiVersion: 1,
    config: {
      formFields: [
        { name: 'webhookUrl', type: 'text', label: 'Webhook URL' },
        { name: 'initBehavior', type: 'text', label: 'Init behavior' }
      ]
    },
    extensions: [
      {
        name: 'run',
        target: 'item.detail.actions',
        label: 'Run',
        prompt: {
          formFields: [
            { name: 'op', type: 'text', label: 'Op', required: true },
            { name: 'arg', type: 'text', label: 'Arg', maxLength: 1000 }
          ]
        }
      }
    ],
    pages: [
      { name: 'reports', label: 'Reports', icon: 'flag' },
      { name: 'mine', label: 'My reports', access: 'user' },
      { name: 'settings', label: 'Root only', access: 'root' },
      { name: 'broken', label: 'Broken', access: 'user' }
    ],
    permissions: { events: ['user.login'] },
    ...overrides
  }
}

describe('PluginManager with plugins in their own process', function () {
  // Each test starts Node.js processes
  this.timeout(20000)

  /** @type {string} */
  let pluginsPath
  /** @type {import('../../../server/managers/PluginManager').PluginEntry} */
  let plugin
  let reader
  let admin
  let root

  const createUser = (username, type) => Database.userModel.create({ username, pash: 'hash', type, isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType(type), bookmarks: [], extraData: {} })

  /**
   * Write and approve the test plugin, then start the plugin system
   *
   * @param {Object} [manifestOverrides]
   * @param {Object} [options]
   * @param {Object} [options.config] saved config
   * @param {string} [options.indexJs]
   * @param {Object} [options.initOptions] for PluginManager.init
   */
  async function startPlugin(manifestOverrides = {}, { config = null, indexJs = PROCESS_PLUGIN_INDEX, initOptions = {} } = {}) {
    const dir = Path.join(pluginsPath, 'proc')
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(Path.join(dir, 'manifest.json'), JSON.stringify(processManifest(manifestOverrides)))
    await fs.writeFile(Path.join(dir, 'index.js'), indexJs)
    await Database.pluginModel.create({ id: PLUGIN_ID, name: 'proc', version: '1.0.0', approvedHash: await hashPluginFolder(dir), isEnabled: true, config })
    await PluginManager.init({ pluginsPath, enabled: true, devPluginsPath: null, ...initOptions })
    plugin = PluginManager.getPlugin(PLUGIN_ID)
    return plugin
  }

  /** @returns {Object} the plugin's storage as saved in the database */
  const storage = () => (plugin.instance?.extraData && typeof plugin.instance.extraData === 'object' ? plugin.instance.extraData : {})

  /**
   * @param {() => any} condition
   * @param {number} [timeoutMs]
   */
  async function waitFor(condition, timeoutMs = 5000) {
    const start = Date.now()
    while (!(await condition())) {
      if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${condition}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  /** @param {number} pid */
  const isAlive = (pid) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  /**
   * Run an op of the test plugin as an item action
   *
   * @param {string} op
   * @param {string} [arg]
   * @param {Object} [user]
   * @returns {Promise<*>} what the op returned, or the action result when it did not succeed
   */
  async function run(op, arg = '', user = reader) {
    const current = PluginManager.getPlugin(PLUGIN_ID)
    const result = await PluginManager.runAction(current, PluginManager.getExtension(current, 'run'), { user, libraryItem: null }, { op, arg })
    if (!result.success || op.startsWith('raw')) return result
    return result.message === null ? undefined : JSON.parse(result.message)
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    pluginsPath = await fs.realpath(await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-plugin-process-test-')))
    reader = await createUser('reader', 'user')
    admin = await createUser('admin', 'admin')
    root = await createUser('root', 'root')

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(async () => {
    await PluginManager.init({ enabled: false })
    sinon.restore()
    await fs.rm(pluginsPath, { recursive: true, force: true })
    await Database.sequelize.close()
  })

  describe('starting and stopping', () => {
    it('should run a plugin with "apiVersion": 1 in its own process with the plugin API', async () => {
      process.env.ABS_PLUGIN_TEST_SECRET = 'not for plugins'
      try {
        await startPlugin()
      } finally {
        delete process.env.ABS_PLUGIN_TEST_SECRET
      }
      expect(plugin.status).to.equal('running')
      expect(plugin.error).to.be.null
      const { pid } = plugin.process
      expect(pid).to.be.a('number').and.not.equal(process.pid)
      expect(isAlive(pid)).to.be.true

      const json = PluginManager.toJSONForAdmin(plugin)
      expect(json.runsInOwnProcess).to.be.true
      expect(json.pid).to.equal(pid)
      expect(json.permissions).to.deep.equal({ network: [], events: ['user.login'], libraryItems: false, users: false, fullAccess: false, htmlPages: false })

      const dataPath = Path.join(pluginsPath, '.data', PLUGIN_ID)
      const init = storage().init
      expect(init.pid).to.equal(pid)
      expect(init.plugin).to.deep.equal({ id: PLUGIN_ID, name: 'proc', version: '1.0.0', path: Path.join(pluginsPath, 'proc'), isDev: false, dataPath })
      expect(init.cwd).to.equal(dataPath)
      expect(init.keys).to.deep.equal(['apiVersion', 'events', 'getConfig', 'libraryItems', 'log', 'plugin', 'signal', 'storage', 'users'])
      expect(init.internals).to.match(/only available to plugins with the "fullAccess" permission/)
      // Nothing from the server's environment but the basics
      expect(init.env.ABS_PLUGIN_TEST_SECRET).to.be.undefined
      const envNames = ['NODE_ENV', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'TZ', 'LANG', 'LC_ALL']
      // Node.js copies the ones Windows programs need from the server when they are missing
      const windowsEnvNames = ['SystemRoot', 'windir', 'SystemDrive', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'PATH', 'USERNAME', 'USERDOMAIN', 'LOGONSERVER']
      if (process.platform === 'win32') envNames.push(...windowsEnvNames)
      expect(Object.keys(init.env)).to.satisfy((keys) => keys.every((key) => envNames.includes(key)))
      expect(init.env.HOME).to.equal(dataPath)
      expect(init.env.TMPDIR).to.equal(Path.join(dataPath, 'tmp'))
      if (process.platform === 'win32') {
        expect(init.env).to.include({ USERPROFILE: dataPath, PATH: '', USERNAME: '', USERDOMAIN: '', LOGONSERVER: '' })
        expect(init.env.HOMEDRIVE + init.env.HOMEPATH).to.equal(dataPath)
      }
      // No network permission, so Node.js keeps the network blocked where its permission model can
      expect(init.execArgv).to.not.include('--allow-net')
      expect((await fs.stat(Path.join(dataPath, 'tmp'))).isDirectory()).to.be.true
    })

    it('should run plugins with the "fullAccess" permission and plugins for API version 0 inside the server', async () => {
      await startPlugin({ permissions: { fullAccess: true } }, { indexJs: 'module.exports.init = () => {}\nmodule.exports.onAction = () => {}\nmodule.exports.onPage = () => ({})' })
      expect(plugin.status).to.equal('running')
      expect(plugin.process).to.be.null
      expect(PluginManager.toJSONForAdmin(plugin).runsInOwnProcess).to.be.false
    })

    it('should call shutdown and end the process when the plugin is disabled', async () => {
      await startPlugin()
      const { pid } = plugin.process
      plugin = await PluginManager.disablePlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('disabled')
      expect(plugin.process).to.be.null
      expect(storage().shutdownAt).to.be.a('number')
      await waitFor(() => !isAlive(pid))
    })

    it('should end the process of a plugin when the plugin system stops', async () => {
      await startPlugin()
      const { pid } = plugin.process
      await PluginManager.shutdown()
      await waitFor(() => !isAlive(pid))
    })

    it('should empty the temporary folder on each start and keep the data folder', async () => {
      await startPlugin()
      const dataPath = Path.join(pluginsPath, '.data', PLUGIN_ID)
      await fs.writeFile(Path.join(dataPath, 'kept.txt'), 'x')
      await fs.writeFile(Path.join(dataPath, 'tmp', 'removed.txt'), 'x')
      plugin = await PluginManager.reloadPlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('running')
      expect(await fs.readdir(dataPath)).to.have.members(['kept.txt', 'tmp'])
      expect(await fs.readdir(Path.join(dataPath, 'tmp'))).to.deep.equal([])
    })

    it('should keep the data folder when uninstalling, unless the data is deleted too', async () => {
      await startPlugin()
      const dataPath = Path.join(pluginsPath, '.data', PLUGIN_ID)
      await PluginManager.uninstallPlugin(PLUGIN_ID)
      expect((await fs.stat(dataPath)).isDirectory()).to.be.true

      await fs.rm(Path.join(pluginsPath, 'proc'), { recursive: true, force: true })
      await Database.pluginModel.destroy({ where: { id: PLUGIN_ID } })
      await startPlugin()
      await PluginManager.uninstallPlugin(PLUGIN_ID, { deleteData: true })
      await fs.stat(dataPath).then(
        () => expect.fail('the data folder was not removed'),
        (error) => expect(error.code).to.equal('ENOENT')
      )
    })

    it('should fail a plugin whose code throws when it is loaded, or has no init', async () => {
      await startPlugin({}, { indexJs: 'throw new Error("load exploded")' })
      expect(plugin.status).to.equal('failed')
      expect(plugin.error).to.equal('load exploded')
      expect(plugin.process).to.be.null

      await fs.writeFile(Path.join(pluginsPath, 'proc', 'index.js'), 'module.exports.onAction = () => {}')
      await Database.pluginModel.update({ approvedHash: await hashPluginFolder(Path.join(pluginsPath, 'proc')) }, { where: { id: PLUGIN_ID } })
      await PluginManager.reloadAll()
      plugin = PluginManager.getPlugin(PLUGIN_ID)
      expect(plugin.error).to.equal('index.js must export an "init" function')
    })

    it('should fail a plugin whose process exits or hangs in init, and end the process', async () => {
      await startPlugin({}, { config: { initBehavior: 'exit' } })
      expect(plugin.status).to.equal('failed')
      expect(plugin.error).to.equal('init failed: The plugin process exited with code 1')

      await PluginManager.saveConfig(plugin, { initBehavior: 'hang' })
      PluginManager.initTimeoutMs = 500
      plugin = await PluginManager.reloadPlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('failed')
      expect(plugin.error).to.equal('init failed: timed out after 0.5 seconds')
      expect(plugin.process).to.be.null
      const pid = storage().hangingPid
      expect(pid).to.be.a('number')
      await waitFor(() => !isAlive(pid))
    })

    it('should write what the plugin logs and prints to the server log', async () => {
      await startPlugin()
      expect(await run('log', 'hello')).to.equal('logged')
      await waitFor(() => Logger.info.calledWith('[Plugin:proc]', 'stderr hello') || Logger.warn.calledWith('[Plugin:proc]', 'stderr hello'))
      expect(Logger.warn.calledWith('[Plugin:proc]', 'hello { n: 1 }')).to.be.true
      expect(Logger.info.calledWith('[Plugin:proc]', 'stdout hello')).to.be.true
      expect(Logger.warn.calledWith('[Plugin:proc]', 'stderr hello')).to.be.true

      // And to the plugin's log, for its settings page
      const entries = PluginManager.logs.get(PLUGIN_ID)
      const fromPlugin = entries.filter((entry) => entry.source === 'plugin').map((entry) => [entry.level, entry.message])
      expect(fromPlugin).to.deep.include.members([
        ['warn', 'hello { n: 1 }'],
        ['info', 'stdout hello'],
        ['warn', 'stderr hello']
      ])
      expect(entries.some((entry) => entry.source === 'server' && entry.message.startsWith('Started plugin "proc" v1.0.0 in its own process'))).to.be.true
    })
  })

  describe('hooks', () => {
    beforeEach(async () => {
      await startPlugin()
    })

    it('should call hooks in the process with plain JSON', async () => {
      const result = await run('echo', 'value')
      expect(result).to.deep.equal({
        arg: 'value',
        user: { id: reader.id, username: 'reader', type: 'user', permissions: { update: false, delete: false, download: true, upload: false } },
        userConfig: {},
        libraryItem: null,
        hasSignal: true
      })
      expect(await run('rawMessage', 'Done')).to.deep.equal({ success: true, message: 'Done' })
      expect(await run('rawError', 'Nope')).to.deep.equal({ success: false, message: 'Nope' })
    })

    it('should keep errors of hooks in the plugin', async () => {
      expect(await run('throw')).to.deep.equal({ success: false, message: null, threw: true, timedOut: false })
      expect(Logger.error.calledWithMatch(sinon.match(/onAction/))).to.be.true
      // Not JSON
      expect(await run('rawNotJson')).to.deep.equal({ success: false, message: null, threw: true, timedOut: false })
      expect(plugin.status).to.equal('running')
      expect(await run('pid')).to.equal(plugin.process.pid)
    })

    it('should abort the signal of a hook that takes too long, in the process', async () => {
      PluginManager.hookTimeoutMs = 100
      expect(await run('hang')).to.deep.equal({ success: false, message: null, threw: true, timedOut: true })
      await waitFor(() => storage().aborted)
      expect(storage().aborted).to.be.a('string')
      expect(plugin.status).to.equal('running')
    })

    it('should save the plugin storage and the storage for users through the server', async () => {
      expect(await run('userStorage')).to.equal(1)
      expect(await run('userStorage')).to.equal(2)
      expect(await run('userStorage', '', admin)).to.equal(1)
      expect((await PluginManager.getUserData(plugin, reader.id)).storage).to.deep.equal({ count: 2 })

      expect(await run('otherUserStorage', admin.id)).to.deep.equal({ ok: true, value: { count: 1, visits: 1 } })
      expect(await run('otherUserStorage', 'no-such-user')).to.deep.include({ ok: false, message: 'User "no-such-user" not found' })

      expect(await run('storageKey', 'x'.repeat(201))).to.deep.include({ ok: false, message: 'storage key must be a string of 1 to 200 characters' })
      expect(await run('storageValue')).to.deep.include({ ok: false, message: 'value must be JSON (string, number, boolean, null, array or object)' })
    })

    it('should give config changes to the process', async () => {
      expect(await run('config')).to.deep.equal({})
      const result = await PluginManager.saveConfig(plugin, { webhookUrl: 'https://example.com/hook', initBehavior: '' })
      expect(result.success).to.be.true
      expect(await run('config')).to.deep.equal({ webhookUrl: 'https://example.com/hook', initBehavior: '' })
      // onConfigSave runs in the process too
      expect((await PluginManager.saveConfig(plugin, { initBehavior: 'reject' })).message).to.equal('Rejected by the plugin')
    })

    it('should refuse calls the plugin has no permission for', async () => {
      expect(await run('users', reader.id)).to.deep.include({ ok: false, message: 'The plugin needs the "users" permission for this: add "users": true to "permissions" in manifest.json' })
      expect(await run('libraryItems', 'li1')).to.deep.include({ ok: false, message: 'The plugin needs the "libraryItems" permission for this: add "libraryItems": true to "permissions" in manifest.json' })
      // The plugin's own settings for a user need no permission
      expect(await run('userConfig', reader.id)).to.deep.equal({ ok: true, value: {} })
      expect(await run('internals')).to.deep.include({ ok: false })
      // A raw api message injected onto the channel cannot crash the server or read a reply back;
      // the server handles the unknown call safely and the plugin keeps running.
      expect(await run('apiRaw', 'Database.models')).to.equal('sent')
      expect(await run('pid')).to.be.a('number')
    })
  })

  describe('permissions', () => {
    it('should give users and library items to plugins with the permissions', async () => {
      await startPlugin({ permissions: { users: true, libraryItems: true } })
      expect(await run('users', reader.id)).to.deep.equal({ ok: true, value: { id: reader.id, username: 'reader', type: 'user', isActive: true } })
      expect(await run('users', 'no-such-user')).to.deep.equal({ ok: true, value: null })
      sinon.stub(Database.libraryItemModel, 'getExpandedById').resolves({ toOldJSONExpanded: () => ({ id: 'li1', mediaType: 'book' }) })
      expect(await run('libraryItems', 'li1')).to.deep.equal({ ok: true, value: { id: 'li1', mediaType: 'book' } })
    })

    it('should only deliver the events the plugin has the permission for', async () => {
      await startPlugin()
      expect(storage().init.subscribeErrors).to.deep.equal(['The plugin cannot subscribe to "libraryItem.added": add it to "permissions.events" in manifest.json'])
      expect(plugin.subscriptions).to.have.length(1)

      ServerEvents.emit('user.login', () => ({ user: { id: reader.id, username: 'reader', type: 'user' } }))
      await waitFor(() => storage()['event:user.login'])
      expect(storage()['event:user.login']).to.deep.equal({ user: { id: reader.id, username: 'reader', type: 'user' } })

      // A plugin that goes around the plugin API is refused by the server
      expect(await run('subscribeRaw', 'libraryItem.added')).to.equal('sent')
      await waitFor(() => Logger.warn.calledWithMatch(sinon.match(/tried to subscribe to "libraryItem.added" without the permission/)))
      expect(plugin.subscriptions).to.have.length(1)
      expect(ServerEvents.hasListeners('libraryItem.added')).to.be.false
    })

    describe('network', () => {
      /** @type {http.Server[]} */
      let servers = []
      const listen = async () => {
        // No keep-alive: a pooled connection would not connect again
        const server = http.createServer((req, res) => {
          res.setHeader('Connection', 'close')
          res.end(`hello from ${req.url}`)
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        servers.push(server)
        return server.address().port
      }

      afterEach(async () => {
        await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
        servers = []
      })

      it('should only connect to the hosts in the manifest and in the config fields it names', async () => {
        const allowedPort = await listen()
        const configPort = await listen()
        await startPlugin({ permissions: { network: [`127.0.0.1:${allowedPort}`, { configField: 'webhookUrl' }] } })

        expect(await run('fetch', `http://127.0.0.1:${allowedPort}/a`)).to.deep.equal({ ok: true, value: 'hello from /a' })
        // Same host, other port
        expect(await run('fetch', `http://127.0.0.1:${configPort}/b`)).to.deep.include({ ok: false, code: 'ERR_PLUGIN_NETWORK' })
        // Same address, other name
        expect(await run('fetch', `http://localhost:${allowedPort}/c`)).to.deep.include({ ok: false, code: 'ERR_PLUGIN_NETWORK' })

        await PluginManager.saveConfig(plugin, { webhookUrl: `http://127.0.0.1:${configPort}/hook` })
        expect(await run('fetch', `http://127.0.0.1:${configPort}/b`)).to.deep.equal({ ok: true, value: 'hello from /b' })
        await PluginManager.saveConfig(plugin, { webhookUrl: '' })
        expect(await run('fetch', `http://127.0.0.1:${configPort}/b`)).to.deep.include({ ok: false, code: 'ERR_PLUGIN_NETWORK' })
      })

      it('should let Node.js allow the network for plugins with network permissions, where its permission model blocks it', async () => {
        // From Node.js 25 the permission model blocks all network access unless --allow-net is given
        const nodeBlocksNetwork = PluginManager.hasPermissionModel && process.allowedNodeEnvironmentFlags.has('--allow-net')
        const port = await listen()
        await startPlugin({ permissions: { network: [`127.0.0.1:${port}`] } })
        expect(storage().init.execArgv.includes('--allow-net')).to.equal(nodeBlocksNetwork)
        expect(await run('fetch', `http://127.0.0.1:${port}/a`)).to.deep.equal({ ok: true, value: 'hello from /a' })
      })

      it('should take one host from a URL setting, never a wildcard', () => {
        const hostsFor = (webhookUrl) => PluginManager.getAllowedHosts({ manifest: { permissions: { network: ['api.example.com', { configField: 'webhookUrl' }] } }, instance: { config: { webhookUrl } } })
        expect(hostsFor('https://hooks.example.com/x')).to.deep.equal(['api.example.com', 'hooks.example.com:443'])
        expect(hostsFor('http://192.168.1.5:8123/api')).to.deep.equal(['api.example.com', '192.168.1.5:8123'])
        for (const wildcard of ['http://*', 'https://*/', 'https://*.example.com', 'http://a*b.example.com:8080']) {
          expect(hostsFor(wildcard), wildcard).to.deep.equal(['api.example.com'])
        }
        expect(hostsFor('ftp://files.example.com')).to.deep.equal(['api.example.com'])
        expect(hostsFor('not a url')).to.deep.equal(['api.example.com'])
      })

      it('should not let plugins listen on ports, use UDP or connect to local sockets', async () => {
        await startPlugin({ permissions: { network: ['*'] } })
        expect(await run('listen')).to.deep.include({ ok: false, code: 'ERR_PLUGIN_NETWORK' })
        expect(await run('udp')).to.deep.include({ ok: false, code: 'ERR_PLUGIN_NETWORK' })
        expect(await run('unixSocket')).to.deep.include({ ok: false, code: 'ERR_PLUGIN_NETWORK' })
        // "*" allows any host
        const port = await listen()
        expect(await run('fetch', `http://127.0.0.1:${port}/any`)).to.deep.equal({ ok: true, value: 'hello from /any' })
      })

      it('should not let a plugin reach a blocked host with an argument array or a custom lookup', async () => {
        const allowedPort = await listen()
        const blockedPort = await listen()
        await startPlugin({ permissions: { network: [`127.0.0.1:${allowedPort}`] } })
        // The allowed port still works
        expect(await run('fetch', `http://127.0.0.1:${allowedPort}/a`)).to.deep.equal({ ok: true, value: 'hello from /a' })
        // An array that names the allowed port in element 0 but really dials the blocked port
        expect(await run('connectArray', `${allowedPort},${blockedPort}`)).to.deep.include({ ok: false, code: 'ERR_PLUGIN_NETWORK' })
        // A custom DNS lookup is refused even for an otherwise-allowed target (it could resolve anywhere)
        expect(await run('connectLookup', String(allowedPort))).to.deep.include({ ok: false, code: 'ERR_PLUGIN_NETWORK' })
      })

      it('should dial the host and port it checked, even when they are getters that change', async () => {
        const allowedPort = await listen()
        const blockedPort = await listen()
        await startPlugin({ permissions: { network: [`127.0.0.1:${allowedPort}`] } })
        const result = await run('connectGetter', `${allowedPort},${blockedPort}`)
        // The guard reads host/port once and passes that snapshot on, so the connection never reaches
        // the blocked port the getter switches to. It either connects to the checked (allowed) port or
        // is refused; it must not reach the blocked port.
        if (result.ok) expect(result.value).to.not.equal(`connected:${blockedPort}`)
        else expect(result).to.include({ code: 'ERR_PLUGIN_NETWORK' })
      })
    })

    describe('files and processes', () => {
      beforeEach(async function () {
        await startPlugin()
        if (!PluginManager.hasPermissionModel) this.skip()
      })

      it('should only write in the data folder', async () => {
        expect(await run('writeFile', 'data')).to.deep.equal({ ok: true, value: null })
        expect(await fs.readFile(Path.join(pluginsPath, '.data', PLUGIN_ID, 'file.txt'), 'utf8')).to.equal('x')
        for (const path of [Path.join(pluginsPath, 'proc', 'index.js'), Path.join(pluginsPath, 'other.txt'), Path.join(os.tmpdir(), 'abs-plugin-test.txt')]) {
          expect(await run('writeFile', path), path).to.deep.include({ ok: false, code: 'ERR_ACCESS_DENIED' })
        }
      })

      it('should only read the plugin folder and the data folder', async () => {
        expect(await run('readFile', Path.join(pluginsPath, 'proc', 'manifest.json'))).to.have.property('ok', true)
        await fs.writeFile(Path.join(pluginsPath, '.data', PLUGIN_ID, 'own.txt'), 'abc')
        expect(await run('readFile', Path.join(pluginsPath, '.data', PLUGIN_ID, 'own.txt'))).to.deep.equal({ ok: true, value: 3 })

        await fs.mkdir(Path.join(pluginsPath, '.data', 'other-plugin'), { recursive: true })
        await fs.writeFile(Path.join(pluginsPath, '.data', 'other-plugin', 'secret.txt'), 'abc')
        // Tests run from the repository root
        for (const path of [Path.join(pluginsPath, '.data', 'other-plugin', 'secret.txt'), Path.resolve('package.json'), '/etc/hostname']) {
          expect(await run('readFile', path), path).to.deep.include({ ok: false, code: 'ERR_ACCESS_DENIED' })
        }
      })

      it('should not start processes or worker threads', async () => {
        expect(await run('spawn')).to.deep.include({ ok: false, code: 'ERR_ACCESS_DENIED' })
        expect(await run('worker')).to.deep.include({ ok: false, code: 'ERR_ACCESS_DENIED' })
      })
    })
  })

  describe('isolation from the server process', () => {
    it('should not let a plugin signal the server process', async () => {
      await startPlugin()
      // Without the fix process.kill(ppid, 'SIGUSR1') / process._debugProcess(ppid) would open the
      // server's inspector, and SIGKILL would stop the server. The stubs throw instead.
      expect(await run('signalParent')).to.deep.include({ ok: false })
      expect((await run('signalParent')).message).to.match(/process\.kill/)
      expect(await run('debugParent')).to.deep.include({ ok: false })
      expect(await run('killParent')).to.deep.include({ ok: false })
      // The server process is unharmed and the plugin still answers
      expect(await run('pid')).to.equal(PluginManager.getPlugin(PLUGIN_ID).process.pid)
    })

    it('should not crash the server when a plugin writes raw bytes to the ipc fd', async () => {
      await startPlugin()
      // Without the fix these bytes reach Node's ipc parser in the server and crash this process.
      // The host closes the ipc channel at startup, so the write just fails in the plugin.
      expect(await run('writeIpc')).to.equal('write failed: EBADF')
      expect(await run('pid')).to.equal(PluginManager.getPlugin(PLUGIN_ID).process.pid)
    })

    it('should drop a plugin that sends a malformed framed message, without crashing the server', async () => {
      await startPlugin({}, { initOptions: { restartDelaysMs: [50], pingIntervalMs: 50, unresponsiveTimeoutMs: 2000 } })
      const firstPid = plugin.process.pid
      await run('writeChannel').catch(() => {})
      // The server kills the offending process and restarts the plugin; it never crashes itself.
      await waitFor(() => !isAlive(firstPid))
      await waitFor(() => PluginManager.getPlugin(PLUGIN_ID).status === 'running')
      expect(PluginManager.getPlugin(PLUGIN_ID).process.pid).to.not.equal(firstPid)
    })
  })

  describe('crashes', () => {
    const initOptions = { restartDelaysMs: [50, 50], pingIntervalMs: 50, unresponsiveTimeoutMs: 400 }

    it('should restart a plugin whose process exits, and give up when it crashes too often', async () => {
      await startPlugin({}, { initOptions })
      const firstPid = plugin.process.pid

      expect(await run('exit')).to.deep.equal({ success: false, message: null, threw: true, timedOut: false })
      expect(plugin.status).to.equal('restarting')
      expect(plugin.error).to.equal('The plugin process exited with code 3. Restarting in 0.05 seconds.')
      expect(PluginManager.toJSONForAdmin(plugin).status).to.equal('restarting')

      await waitFor(() => PluginManager.getPlugin(PLUGIN_ID).status === 'running')
      plugin = PluginManager.getPlugin(PLUGIN_ID)
      expect(plugin.process.pid).to.not.equal(firstPid)
      expect(storage().init.starts).to.equal(2)
      expect(await run('pid')).to.equal(plugin.process.pid)

      await run('crashLater')
      await waitFor(() => PluginManager.getPlugin(PLUGIN_ID).status === 'restarting')
      await waitFor(() => PluginManager.getPlugin(PLUGIN_ID).status === 'running')
      plugin = PluginManager.getPlugin(PLUGIN_ID)

      // The third crash in 10 minutes
      await run('rejectLater')
      await waitFor(() => PluginManager.getPlugin(PLUGIN_ID).status === 'failed')
      plugin = PluginManager.getPlugin(PLUGIN_ID)
      expect(plugin.error).to.match(/^The plugin process exited with code 1\. It crashed 3 times in 10 minutes, so it was not restarted\. Reload it to try again\.$/)
      expect(plugin.process).to.be.null

      // Reloading starts it again
      plugin = await PluginManager.reloadPlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('running')
    })

    it('should kill and restart a plugin that stops responding', async () => {
      await startPlugin({}, { initOptions: { ...initOptions, hookTimeoutMs: 10000 } })
      const firstPid = plugin.process.pid
      const result = await run('busy')
      expect(result).to.deep.equal({ success: false, message: null, threw: true, timedOut: false })
      expect(plugin.error).to.match(/^The plugin process was stopped because it did not respond for \d+ seconds\. Restarting in 0\.05 seconds\.$/)
      await waitFor(() => !isAlive(firstPid))
      await waitFor(() => PluginManager.getPlugin(PLUGIN_ID).status === 'running')
    })

    it('should not restart a plugin whose files changed before the restart', async () => {
      await startPlugin({}, { initOptions: { ...initOptions, restartDelaysMs: [300] } })
      await run('exit')
      expect(plugin.status).to.equal('restarting')
      await fs.appendFile(Path.join(pluginsPath, 'proc', 'index.js'), '\n// changed')
      await waitFor(() => PluginManager.getPlugin(PLUGIN_ID).status === 'awaitingApproval')
    })

    it('should not restart a plugin that was disabled while it waited to restart', async () => {
      await startPlugin({}, { initOptions: { ...initOptions, restartDelaysMs: [200] } })
      await run('exit')
      plugin = await PluginManager.disablePlugin(PLUGIN_ID)
      expect(plugin.status).to.equal('disabled')
      await new Promise((resolve) => setTimeout(resolve, 400))
      expect(PluginManager.getPlugin(PLUGIN_ID).status).to.equal('disabled')
    })
  })

  describe('pages', () => {
    beforeEach(async () => {
      await startPlugin()
    })

    const page = (name) => plugin.manifest.pages.find((p) => p.name === name)

    it('should list the pages each user can open', () => {
      const pagesFor = (user) =>
        PluginManager.getPluginsForUser(user)
          .find((p) => p.id === PLUGIN_ID)
          .pages.map((p) => p.name)
      expect(pagesFor(reader)).to.deep.equal(['mine', 'broken'])
      expect(pagesFor(admin)).to.deep.equal(['reports', 'mine', 'broken'])
      expect(pagesFor(root)).to.deep.equal(['reports', 'mine', 'settings', 'broken'])
      const [reports] = PluginManager.getPluginsForUser(root).find((p) => p.id === PLUGIN_ID).pages
      expect(reports).to.deep.equal({ name: 'reports', label: 'Reports', labelKey: null, icon: 'flag', type: 'blocks' })
    })

    it('should give the checked page content', async () => {
      const { content } = await PluginManager.getPageContent(plugin, page('reports'), admin, { language: 'DE' })
      expect(content.title).to.equal('Reports')
      expect(content.blocks.map((block) => block.type)).to.deep.equal(['heading', 'text', 'stats', 'table', 'form', 'buttons', 'links'])
      expect(content.blocks[1]).to.deep.equal({ type: 'text', text: 'Language: de', style: 'muted' })
      expect(content.blocks[2]).to.deep.equal({ type: 'stats', items: [{ label: 'Open', value: '2' }] })
      expect(content.blocks[3]).to.deep.equal({
        type: 'table',
        columns: [{ key: 'title', label: 'Title' }],
        rows: [
          { id: 'r1', cells: ['First'] },
          { id: 'r2', cells: ['Second'] }
        ],
        rowActions: [{ name: 'dismiss', label: 'Dismiss', style: 'error', confirm: 'Dismiss it?' }],
        emptyText: null
      })
      expect(content.blocks[4]).to.deep.include({ type: 'form', name: 'add', submitLabel: 'Add', values: {} })
      expect(content.blocks[5]).to.deep.equal({ type: 'buttons', buttons: [{ name: 'clear', label: 'Clear all', style: 'primary', confirm: null, data: { all: true } }] })

      expect((await PluginManager.getPageContent(plugin, page('reports'), admin, { language: '../x' })).content.blocks[1].text).to.equal('Language: null')
      expect(await PluginManager.getPageContent(plugin, page('broken'), reader)).to.deep.equal({ status: 500, error: 'Plugin returned an invalid page' })
    })

    it('should run the actions on the page with checked values', async () => {
      // Form: the values are checked against the form fields
      let result = await PluginManager.runPageAction(plugin, page('reports'), admin, { action: 'add', values: { title: 'x'.repeat(21) } })
      expect(result).to.deep.equal({ success: false, message: null, errors: ['"Title" must be at most 20 characters'] })
      result = await PluginManager.runPageAction(plugin, page('reports'), admin, { action: 'add', values: { title: 'Third', extra: 'dropped' } })
      expect(result).to.deep.equal({ success: true, message: 'add done' })
      expect(storage().lastPageAction).to.deep.equal({ pageName: 'reports', action: 'add', data: { title: 'Third' }, user: { id: admin.id, username: 'admin', type: 'admin', permissions: { update: true, delete: false, download: true, upload: true } } })

      // Row action: only for a row on the page
      expect(await PluginManager.runPageAction(plugin, page('reports'), admin, { action: 'dismiss', rowId: 'r9' })).to.deep.equal({ status: 404, error: 'This action is not on the page. Load the page again.' })
      expect((await PluginManager.runPageAction(plugin, page('reports'), admin, { action: 'dismiss', rowId: 'r1' })).success).to.be.true
      expect(storage().lastPageAction.data).to.deep.equal({ rowId: 'r1' })
      expect(storage().reports.map((r) => r.id)).to.deep.equal(['r2', 'r3'])

      // Button: the data the page gave it, not what the client sends
      expect((await PluginManager.runPageAction(plugin, page('reports'), admin, { action: 'clear', values: { all: false } })).success).to.be.true
      expect(storage().lastPageAction.data).to.deep.equal({ all: true })

      expect(await PluginManager.runPageAction(plugin, page('reports'), admin, { action: 'nope' })).to.deep.equal({ status: 404, error: 'This action is not on the page. Load the page again.' })
      expect(await PluginManager.runPageAction(plugin, page('reports'), admin, { action: null })).to.deep.equal({ status: 400, error: 'action is required' })
    })
  })
})
