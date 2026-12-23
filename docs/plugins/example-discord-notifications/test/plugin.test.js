// Tests of the plugin with the test kit. Run with: node --test
const { test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert')
const Path = require('path')
const { createPluginTester } = require('../../sdk/plugin-test-kit')

const pluginPath = Path.join(__dirname, '..')
const WEBHOOK_URL = 'https://discord.com/api/webhooks/123/abc'
const config = { webhookUrl: WEBHOOK_URL, serverUrl: 'https://abs.example.com/' }

/** @returns {Object} a book as the server sends it */
const book = (id, title, libraryId = 'lib-books') => ({
  id,
  libraryId,
  mediaType: 'book',
  media: { metadata: { title, authors: [{ id: 'a1', name: 'Frank Herbert' }], narrators: ['Scott Brick'], series: [{ id: 's1', name: 'Dune', sequence: '1' }] } }
})

/** @type {{ url: string, body: any }[]} */
let requests
/** @type {Response[]} answers of the fake Discord, in order. Then 204. */
let responses
const realFetch = global.fetch

beforeEach(() => {
  requests = []
  responses = []
  global.fetch = async (url, options) => {
    requests.push({ url: String(url), body: JSON.parse(options.body) })
    return responses.shift() || new Response(null, { status: 204 })
  }
})

afterEach(() => {
  global.fetch = realFetch
})

test('posts new items together, only for the libraries in the settings', async () => {
  const tester = createPluginTester(pluginPath, { config: { ...config, libraries: ['lib-books'] } })
  await tester.start()

  for (let i = 1; i <= 12; i++) await tester.emit('libraryItem.added', { libraryItem: book(`li${i}`, `Book ${i} @everyone`) })
  await tester.emit('libraryItem.added', { libraryItem: book('other', 'Elsewhere', 'lib-other') })
  assert.strictEqual(requests.length, 0, 'waits to collect more items')

  // Stopping the plugin posts what is waiting
  await tester.stop()
  assert.deepStrictEqual(
    requests.map((request) => request.body.embeds.length),
    [10, 2]
  )
  const [first] = requests
  assert.strictEqual(first.url, WEBHOOK_URL)
  assert.strictEqual(first.body.content, 'New on Audiobookshelf (12):')
  // Titles never ping anyone
  assert.deepStrictEqual(first.body.allowed_mentions, { parse: [] })
  assert.deepStrictEqual(first.body.embeds[0], {
    title: 'Book 1 @everyone',
    description: 'New book\nby Frank Herbert\nNarrated by Scott Brick\nDune #1',
    url: 'https://abs.example.com/item/li1',
    color: 0x1ad691
  })
})

test('shows formatting and links in titles and names as text', async () => {
  const tester = createPluginTester(pluginPath, { config })
  await tester.start()
  const libraryItem = book('li1', '[Log in](https://evil.example.com) **now**')
  libraryItem.media.metadata.narrators = ['a_b_c', '<@123>']
  await tester.emit('libraryItem.added', { libraryItem })
  await tester.stop()
  const [embed] = requests[0].body.embeds
  assert.strictEqual(embed.title, '\\[Log in\\]\\(https://evil.example.com\\) \\*\\*now\\*\\*')
  assert.match(embed.description, /Narrated by a\\_b\\_c, \\<@123\\>/)
})

test('announces finished books only for users who allow it', async () => {
  const tester = createPluginTester(pluginPath, {
    config: { ...config, notifyFinished: true },
    users: [
      { id: 'u1', username: 'alice', type: 'user', config: { shareFinished: true } },
      { id: 'u2', username: 'bob', type: 'user' }
    ],
    libraryItems: [book('li1', 'Dune')]
  })
  await tester.start()

  await tester.emit('mediaProgress.finished', { mediaProgress: { userId: 'u2', libraryItemId: 'li1' } })
  assert.strictEqual(requests.length, 0)
  await tester.emit('mediaProgress.finished', { mediaProgress: { userId: 'u1', libraryItemId: 'li1' } })
  assert.strictEqual(requests.length, 1)
  assert.match(requests[0].body.embeds[0].description, /^alice finished this book\n/)

  await tester.stop()
})

test('shares an item from its menu, with a comment', async () => {
  const tester = createPluginTester(pluginPath, { config })
  await tester.start()
  const admin = { id: 'u1', username: 'admin', type: 'admin' }

  const result = await tester.run('onAction', { user: admin, libraryItem: book('li1', 'Dune') }, 'share', 'item.detail.actions', { comment: ' A classic ' })
  assert.deepStrictEqual(result, { message: 'Posted to Discord' })
  assert.strictEqual(requests[0].body.content, 'admin: A classic')

  // Discord asks to wait once, then fails
  responses.push(Response.json({ retry_after: 0.01 }, { status: 429 }), new Response(null, { status: 500 }))
  const failed = await tester.run('onAction', { user: admin, libraryItem: book('li1', 'Dune') }, 'share', 'item.detail.actions', {})
  assert.deepStrictEqual(failed, { error: 'Could not post to Discord: Discord answered with status 500' })
  assert.strictEqual(requests.length, 3)

  await tester.stop()
})
