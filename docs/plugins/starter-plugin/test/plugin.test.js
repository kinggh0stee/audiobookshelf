// Run with: node --test
const { test } = require('node:test')
const assert = require('node:assert')
const Path = require('path')
const { createPluginTester } = require('../../sdk/plugin-test-kit')

const pluginPath = Path.join(__dirname, '..')
const alice = { id: 'user-1', username: 'alice', type: 'user' }
const libraryItem = { id: 'item-1', mediaType: 'book', media: { metadata: { title: 'Dune' } } }

test('says hello to the user, and counts their hellos', async () => {
  const tester = createPluginTester(pluginPath)
  await tester.start()

  const result = await tester.run('onAction', { user: alice, libraryItem }, 'sayHello', 'item.detail.actions', {})
  assert.deepStrictEqual(result, { message: 'Hello, alice! You said hello to "Dune" (1 times so far).' })
  await tester.run('onAction', { user: alice, libraryItem }, 'sayHello', 'item.detail.actions', {})
  assert.deepStrictEqual(tester.getUserStorage(alice.id), { helloCount: 2 })

  await tester.stop()
})

test('uses the greeting from the settings', async () => {
  const tester = createPluginTester(pluginPath, { config: { greeting: 'Hi' } })
  await tester.start()

  const result = await tester.run('onAction', { user: alice, libraryItem }, 'sayHello', 'item.detail.actions', {})
  assert.match(result.message, /^Hi, alice!/)
  const { name, version } = tester.plugin.manifest
  assert.deepStrictEqual(tester.logs[0], { level: 'info', message: `${name} v${version} started` })

  await tester.stop()
})
