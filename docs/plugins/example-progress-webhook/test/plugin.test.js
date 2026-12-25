// Tests of the plugin with the test kit. Run with: node --test
const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert')
const Path = require('path')
const { createPluginTester } = require('../../sdk/plugin-test-kit')

const pluginPath = Path.join(__dirname, '..')
const config = { endpointUrl: 'https://sync.example.com/abs', token: 'secret-token' }
const users = [
  { id: 'u1', username: 'alice', type: 'user', config: { syncProgress: true, externalId: 'alice@sync' } },
  { id: 'u2', username: 'bob', type: 'user', config: { syncProgress: false } },
  { id: 'u3', username: 'carol', type: 'user' }
]
const libraryItems = [
  { id: 'li1', libraryId: 'lib1', mediaType: 'book', media: { metadata: { title: 'Dune', authors: [{ id: 'a1', name: 'Frank Herbert' }], isbn: '9780441013593', asin: null } } },
  { id: 'li2', libraryId: 'lib2', mediaType: 'podcast', media: { metadata: { title: 'A Podcast', author: 'Someone' }, episodes: [{ id: 'ep1', title: 'Episode 1' }] } }
]

/** @returns {Object} progress as the server sends it in events */
const progress = (userId, libraryItemId, changes = {}) => ({
  mediaProgress: { userId, libraryItemId, mediaItemId: `media-${libraryItemId}`, episodeId: null, progress: 0.5, currentTime: 1800, duration: 3600, isFinished: false, finishedAt: null, lastUpdate: 1, ...changes }
})

/** @type {{ url: string, headers: Object, body: any }[]} */
let requests
let failRequests
const realFetch = global.fetch

beforeEach(() => {
  requests = []
  failRequests = false
  global.fetch = async (url, options) => {
    requests.push({ url: String(url), headers: options.headers, body: JSON.parse(options.body) })
    return new Response(null, { status: failRequests ? 503 : 200 })
  }
})

afterEach(() => {
  global.fetch = realFetch
})

test('sends progress of users who turned it on, at most once in the interval', async () => {
  const tester = createPluginTester(pluginPath, { config, users, libraryItems })
  await tester.start()

  await tester.emit('mediaProgress.updated', progress('u1', 'li1'))
  await tester.emit('mediaProgress.updated', progress('u1', 'li1', { progress: 0.6 }))
  await tester.emit('mediaProgress.updated', progress('u2', 'li1'))
  await tester.emit('mediaProgress.updated', progress('u3', 'li1'))
  assert.strictEqual(requests.length, 1)
  const [{ url, headers, body }] = requests
  assert.strictEqual(url, config.endpointUrl)
  assert.strictEqual(headers.Authorization, 'Bearer secret-token')
  assert.deepStrictEqual(body.user, { id: 'u1', username: 'alice', externalId: 'alice@sync' })
  assert.deepStrictEqual(body.item, { id: 'li1', libraryId: 'lib1', mediaType: 'book', title: 'Dune', authors: ['Frank Herbert'], isbn: '9780441013593', asin: null, episode: null })
  assert.deepStrictEqual(body.progress, { progress: 0.5, currentTime: 1800, duration: 3600, isFinished: false, finishedAt: null, lastUpdate: 1 })
  assert.strictEqual(body.event, 'progress')

  // Finishing is always sent
  await tester.emit('mediaProgress.finished', progress('u1', 'li2', { episodeId: 'ep1', isFinished: true, progress: 1 }))
  assert.strictEqual(requests.length, 2)
  assert.deepStrictEqual(requests[1].body.item.episode, { id: 'ep1', title: 'Episode 1' })
  assert.strictEqual(requests[1].body.event, 'finished')
  await tester.stop()
})

test('keeps failed updates and sends them again with the job', async () => {
  const tester = createPluginTester(pluginPath, { config, users, libraryItems })
  await tester.start()

  failRequests = true
  await tester.emit('mediaProgress.finished', progress('u1', 'li1', { isFinished: true, progress: 1 }))
  assert.strictEqual(tester.storage.queue.length, 1)
  assert.deepStrictEqual(await tester.run('onJob', {}, 'retry'), { error: 'Sent 0 of 1 update(s). The rest are sent next time.' })

  failRequests = false
  assert.deepStrictEqual(await tester.run('onJob', {}, 'retry'), { message: 'Sent 1 of 1 update(s)' })
  assert.deepStrictEqual(tester.storage.queue, [])
  // The same update, sent again
  assert.strictEqual(requests.length, 3)
  assert.strictEqual(requests[2].body.id, requests[0].body.id)
  assert.deepStrictEqual(await tester.run('onJob', {}, 'retry'), { message: 'Nothing to send' })
  await tester.stop()
})

test('keeps every update when several fail at the same time', async () => {
  const names = ['alice', 'bob', 'carol', 'dave']
  const tester = createPluginTester(pluginPath, { config, users: names.map((name) => ({ id: name, username: name, type: 'user', config: { syncProgress: true } })), libraryItems })
  await tester.start()

  failRequests = true
  await Promise.all(names.map((name) => tester.emit('mediaProgress.updated', progress(name, 'li1'))))
  assert.deepStrictEqual(tester.storage.queue.map(({ update }) => update.user.id).sort(), names)

  // Another one fails while the job sends these
  /** @type {Promise<any>|null} */
  let finished = null
  global.fetch = async (url, options) => {
    if (!finished) finished = tester.emit('mediaProgress.finished', progress('alice', 'li1', { isFinished: true, progress: 1 }))
    return new Response(null, { status: JSON.parse(String(options?.body)).event === 'finished' ? 503 : 200 })
  }
  assert.deepStrictEqual(await tester.run('onJob', {}, 'retry'), { message: 'Sent 4 of 4 update(s)' })
  await finished
  assert.deepStrictEqual(
    tester.storage.queue.map(({ update }) => update.event),
    ['finished']
  )
  await tester.stop()
})

test('does not send queued updates after a user turned it off, or to another address', async () => {
  const tester = createPluginTester(pluginPath, { config, users: [users[0], { ...users[1], config: { syncProgress: true } }], libraryItems })
  await tester.start()
  failRequests = true
  await tester.emit('mediaProgress.finished', progress('u1', 'li1', { isFinished: true, progress: 1 }))
  await tester.emit('mediaProgress.finished', progress('u2', 'li1', { isFinished: true, progress: 1 }))
  failRequests = false
  requests = []

  await tester.saveUserConfig('u1', { syncProgress: false })
  assert.deepStrictEqual(await tester.run('onJob', {}, 'retry'), { message: 'Sent 1 of 2 update(s), removed 1 that should not be sent any more' })
  assert.deepStrictEqual(
    requests.map((request) => request.body.user.id),
    ['u2']
  )

  failRequests = true
  await tester.emit('mediaProgress.finished', progress('u2', 'li2', { isFinished: true, progress: 1 }))
  failRequests = false
  requests = []
  await tester.saveConfig({ endpointUrl: 'https://other.example.com/abs' })
  assert.deepStrictEqual(await tester.run('onJob', {}, 'retry'), { message: 'Sent 0 of 1 update(s), removed 1 that should not be sent any more' })
  assert.deepStrictEqual([requests, tester.storage.queue], [[], []])
  await tester.stop()
})

test('shows users their last updates, and lets them clear the list', async () => {
  const tester = createPluginTester(pluginPath, { config, users, libraryItems })
  await tester.start()
  await tester.emit('mediaProgress.updated', progress('u1', 'li1'))

  const page = await tester.run('onPage', { user: 'u1' }, 'status', { language: null })
  assert.deepStrictEqual(page.blocks[0], { type: 'text', text: 'Your listening progress is sent to sync.example.com.', style: 'success' })
  assert.deepStrictEqual(
    page.blocks[2].rows.map((row) => [row.title, row.progress, row.result]),
    [['Dune', '50%', 'Sent']]
  )
  assert.deepStrictEqual(await tester.run('onPageAction', { user: 'u1' }, 'status', 'clearHistory', {}), { message: 'List cleared' })
  assert.deepStrictEqual(tester.getUserStorage('u1'), { history: [] })

  const otherPage = await tester.run('onPage', { user: 'u2' }, 'status', { language: null })
  assert.strictEqual(otherPage.blocks[0].style, 'muted')
  await tester.stop()
})

test('only lets users turn it on when the address is set', async () => {
  const tester = createPluginTester(pluginPath, { users })
  await tester.start()
  assert.deepStrictEqual(await tester.saveUserConfig('u3', { syncProgress: true }), { success: false, message: 'Your admin has not set up where to send progress yet' })
  await tester.saveConfig(config)
  assert.deepStrictEqual(await tester.saveUserConfig('u3', { syncProgress: true }), { success: true, message: 'Your progress will be sent' })
  await tester.stop()
})
