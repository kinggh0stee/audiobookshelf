const { expect } = require('chai')
const sinon = require('sinon')

const SocketAuthority = require('../../server/SocketAuthority')

describe('SocketAuthority', () => {
  describe('pluginLogEmitter', () => {
    let savedClients

    beforeEach(() => {
      savedClients = SocketAuthority.clients
    })

    afterEach(() => {
      SocketAuthority.clients = savedClients
    })

    const client = (id, user, listeners) => ({ id, socket: { emit: sinon.spy() }, user, pluginLogListeners: listeners ? new Set(listeners) : undefined })

    it('should only send log lines to admins who listen to the plugin', () => {
      const admin = client('a', { isAdminOrUp: true }, ['plugin-1'])
      const otherPlugin = client('b', { isAdminOrUp: true }, ['plugin-2'])
      const notListening = client('c', { isAdminOrUp: true })
      const formerAdmin = client('d', { isAdminOrUp: false }, ['plugin-1'])
      const noUser = client('e', null, ['plugin-1'])
      SocketAuthority.clients = { a: admin, b: otherPlugin, c: notListening, d: formerAdmin, e: noUser }

      const entry = { id: 1, timestamp: new Date().toISOString(), level: 'info', source: 'plugin', message: 'hello' }
      SocketAuthority.pluginLogEmitter('plugin-1', entry)

      expect(admin.socket.emit.calledOnceWithExactly('plugin_log', { pluginId: 'plugin-1', entry })).to.be.true
      for (const other of [otherPlugin, notListening, formerAdmin, noUser]) {
        expect(other.socket.emit.called).to.be.false
      }
    })
  })
})
