const { expect } = require('chai')
const { PluginLogs, formatLogArgs, MAX_MESSAGE_LENGTH } = require('../../../server/utils/pluginLogs')

describe('pluginLogs', () => {
  describe('PluginLogs', () => {
    it('should keep lines for each plugin, oldest first, with increasing ids', () => {
      const logs = new PluginLogs()
      const first = logs.add('a', 'info', 'started', 'server')
      logs.add('b', 'warn', 'other plugin', 'plugin')
      const third = logs.add('a', 'error', 'failed', 'plugin')

      expect(logs.get('a').map((entry) => entry.message)).to.deep.equal(['started', 'failed'])
      expect(first).to.include({ level: 'info', source: 'server', message: 'started' })
      expect(third.id).to.be.greaterThan(first.id)
      expect(new Date(first.timestamp).toISOString()).to.equal(first.timestamp)
      expect(logs.get('a', { after: first.id })).to.deep.equal([third])
      expect(logs.get('missing')).to.deep.equal([])
    })

    it('should keep only the newest lines, and cut long messages', () => {
      const logs = new PluginLogs({ maxEntries: 3 })
      for (let i = 1; i <= 5; i++) logs.add('a', 'info', `line ${i}`, 'plugin')
      expect(logs.get('a').map((entry) => entry.message)).to.deep.equal(['line 3', 'line 4', 'line 5'])

      const long = logs.add('a', 'info', 'x'.repeat(MAX_MESSAGE_LENGTH + 100), 'plugin')
      expect(long.message).to.have.length(MAX_MESSAGE_LENGTH + 1)
      expect(long.message.endsWith('…')).to.be.true
    })

    it('should use known levels and sources only, and skip lines without a plugin id', () => {
      const logs = new PluginLogs()
      expect(logs.add('a', 'fatal', 'x', 'other')).to.include({ level: 'info', source: 'plugin' })
      expect(logs.add(null, 'info', 'x', 'plugin')).to.be.null
      expect(logs.add('', 'info', 'x', 'plugin')).to.be.null
    })

    it('should clear the lines of one plugin or of all', () => {
      const logs = new PluginLogs()
      logs.add('a', 'info', 'x', 'plugin')
      logs.add('b', 'info', 'y', 'plugin')
      logs.clear('a')
      expect(logs.get('a')).to.deep.equal([])
      expect(logs.get('b')).to.have.length(1)
      logs.clearAll()
      expect(logs.get('b')).to.deep.equal([])
    })

    it('should tell listeners about new lines, even when one listener throws', () => {
      const logs = new PluginLogs()
      const received = []
      logs.onEntry(() => {
        throw new Error('listener exploded')
      })
      const stop = logs.onEntry((pluginId, entry) => received.push([pluginId, entry.message]))
      logs.add('a', 'info', 'first', 'plugin')
      stop()
      logs.add('a', 'info', 'second', 'plugin')
      expect(received).to.deep.equal([['a', 'first']])
    })
  })

  describe('formatLogArgs', () => {
    it('should join arguments as the server log does', () => {
      expect(formatLogArgs(['Synced', 3, 'items', { ok: true }])).to.equal('Synced 3 items { ok: true }')
      expect(formatLogArgs([new Error('boom')])).to.include('Error: boom')
    })
  })
})
