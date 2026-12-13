const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../server/Database')
const Logger = require('../../server/Logger')
const ServerEvents = require('../../server/ServerEvents')
const SocketAuthority = require('../../server/SocketAuthority')
const PlaybackSession = require('../../server/objects/PlaybackSession')

describe('ServerEvents', () => {
  /** @type {Object<string, Object[]>} */
  let received
  /** @type {(() => void)[]} */
  let unsubscribes

  const listen = (...names) => {
    for (const name of names) {
      unsubscribes.push(ServerEvents.on(name, (payload) => (received[name] = received[name] || []).push(payload)))
    }
  }

  beforeEach(() => {
    received = {}
    unsubscribes = []
    sinon.stub(Logger, 'error')
  })

  afterEach(() => {
    unsubscribes.forEach((unsubscribe) => unsubscribe())
    sinon.restore()
  })

  it('should only build the payload when something listens', () => {
    const getPayload = sinon.stub().returns({ a: 1 })
    ServerEvents.emit('user.login', getPayload)
    expect(getPayload.called).to.be.false

    listen('user.login')
    ServerEvents.emit('user.login', getPayload)
    expect(received['user.login']).to.deep.equal([{ a: 1 }])
  })

  it('should never throw into the code that emits', () => {
    listen('user.login')
    expect(() =>
      ServerEvents.emit('user.login', () => {
        throw new Error('bad payload')
      })
    ).to.not.throw()
    unsubscribes.push(
      ServerEvents.on('user.login', () => {
        throw new Error('bad listener')
      })
    )
    expect(() => ServerEvents.emit('user.login', () => ({}))).to.not.throw()
    expect(Logger.error.calledTwice).to.be.true
  })

  it('SocketAuthority should emit library item events for plugins', () => {
    listen('libraryItem.added', 'libraryItem.updated')
    const item = (id) => ({ id, toOldJSONExpanded: () => ({ id }) })
    SocketAuthority.libraryItemEmitter('item_added', item('a'))
    SocketAuthority.libraryItemEmitter('item_updated', item('b'))
    SocketAuthority.libraryItemsEmitter('items_added', [item('c'), item('d')])
    SocketAuthority.libraryItemsEmitter('items_updated', [item('e')])

    expect(received['libraryItem.added'].map((p) => p.libraryItem.id)).to.deep.equal(['a', 'c', 'd'])
    expect(received['libraryItem.updated'].map((p) => p.libraryItem.id)).to.deep.equal(['b', 'e'])
  })

  it('PlaybackSession should leave device info out of server events', () => {
    const session = new PlaybackSession()
    session.id = 'session1'
    session.userId = 'user1'
    session.deviceInfo = { toJSON: () => ({ ipAddress: '10.0.0.1' }) }
    const json = session.toJSONForServerEvent()
    expect(json.id).to.equal('session1')
    expect(json).to.not.have.property('deviceInfo')
    expect(JSON.stringify(json)).to.not.include('10.0.0.1')
  })

  describe('media progress', () => {
    let user
    let book

    beforeEach(async () => {
      global.ServerSettings = {}
      Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
      Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
      await Database.buildModels()
      user = await Database.userModel.create({ username: 'user', pash: 'hash', type: 'user', isActive: true, permissions: {}, bookmarks: [], extraData: {} })
      book = await Database.bookModel.create({ title: 'Book', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    })

    afterEach(async () => {
      await Database.sequelize.close()
    })

    it('should emit mediaProgress.updated on every save and mediaProgress.finished once when it becomes finished', async () => {
      listen('mediaProgress.updated', 'mediaProgress.finished')
      const progress = await Database.mediaProgressModel.create({ userId: user.id, mediaItemId: book.id, mediaItemType: 'book', duration: 100, currentTime: 10, isFinished: false, extraData: { libraryItemId: 'li1', progress: 0.1 } })
      expect(received['mediaProgress.updated']).to.have.length(1)
      expect(received['mediaProgress.updated'][0].mediaProgress).to.include({ userId: user.id, libraryItemId: 'li1', currentTime: 10, isFinished: false })
      expect(received['mediaProgress.finished']).to.be.undefined

      progress.isFinished = true
      await progress.save()
      progress.currentTime = 100
      await progress.save()
      expect(received['mediaProgress.updated']).to.have.length(3)
      expect(received['mediaProgress.finished']).to.have.length(1)
      expect(received['mediaProgress.finished'][0].mediaProgress.isFinished).to.be.true

      await Database.mediaProgressModel.create({ userId: user.id, mediaItemId: book.id, mediaItemType: 'book', duration: 100, currentTime: 100, isFinished: true, extraData: { libraryItemId: 'li2' } })
      expect(received['mediaProgress.finished']).to.have.length(2)
    })
  })
})
