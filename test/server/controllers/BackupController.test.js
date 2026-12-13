const { expect } = require('chai')
const sinon = require('sinon')

const Logger = require('../../../server/Logger')
const BackupController = require('../../../server/controllers/BackupController')
const PluginManager = require('../../../server/managers/PluginManager')

describe('BackupController', () => {
  describe('rootWhenPluginsEnabled', () => {
    let res
    let next

    beforeEach(() => {
      sinon.stub(Logger, 'warn')
      res = { status: sinon.stub().returnsThis(), send: sinon.stub() }
      next = sinon.stub()
    })

    afterEach(() => {
      sinon.restore()
    })

    it('should refuse admins while plugins are on', () => {
      sinon.stub(PluginManager, 'enabled').value(true)
      BackupController.rootWhenPluginsEnabled({ user: { username: 'admin', isRoot: false } }, res, next)
      expect(res.status.calledWith(403)).to.equal(true)
      expect(next.called).to.equal(false)
    })

    it('should allow the root user while plugins are on', () => {
      sinon.stub(PluginManager, 'enabled').value(true)
      BackupController.rootWhenPluginsEnabled({ user: { username: 'root', isRoot: true } }, res, next)
      expect(next.calledOnce).to.equal(true)
    })

    it('should allow admins while plugins are off', () => {
      sinon.stub(PluginManager, 'enabled').value(false)
      BackupController.rootWhenPluginsEnabled({ user: { username: 'admin', isRoot: false } }, res, next)
      expect(next.calledOnce).to.equal(true)
    })
  })
})
