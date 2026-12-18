const { expect } = require('chai')
const sinon = require('sinon')

const SocketAuthority = require('../../server/SocketAuthority')
const { makeUser, connectUsers } = require('./socketTestUtils')

describe('SocketAuthority', () => {
  let sockets

  afterEach(() => {
    sockets?.restore()
    sockets = null
  })

  describe('libraryEmitter', () => {
    it('sends only to users who can access the library', () => {
      const admin = makeUser('admin', 'admin')
      const allLibraries = makeUser('all', 'user')
      const libraryA = makeUser('a', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-a'] })
      const libraryB = makeUser('b', 'user', { accessAllLibraries: false, librariesAccessible: ['lib-b'] })
      sockets = connectUsers([admin, allLibraries, libraryA, libraryB])

      SocketAuthority.libraryEmitter('author_updated', { id: 'author-1', libraryId: 'lib-b' }, 'lib-b')

      expect(sockets.received('admin', 'author_updated')).to.have.length(1)
      expect(sockets.received('all', 'author_updated')).to.have.length(1)
      expect(sockets.received('b', 'author_updated')).to.deep.equal([{ id: 'author-1', libraryId: 'lib-b' }])
      expect(sockets.received('a', 'author_updated')).to.have.length(0)
    })
  })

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
