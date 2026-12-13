const { expect } = require('chai')
const sinon = require('sinon')
const http = require('http')
const express = require('express')

const ApiRouter = require('../../../server/routers/ApiRouter')
const BackupController = require('../../../server/controllers/BackupController')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')
const PluginManager = require('../../../server/managers/PluginManager')
const Auth = require('../../../server/Auth')
const Logger = require('../../../server/Logger')

const USERS = {
  admin: { id: 'admin-id', username: 'admin', isAdminOrUp: true, isRoot: false },
  root: { id: 'root-id', username: 'root', isAdminOrUp: true, isRoot: true }
}

describe('ApiRouter', () => {
  describe('routes that could let an admin log in as the root user', () => {
    let server
    let baseUrl

    /**
     * @param {'admin'|'root'} username
     * @param {string} method
     * @param {string} path
     * @returns {Promise<number>} the response status
     */
    function requestAs(username, method, path) {
      return new Promise((resolve, reject) => {
        const request = http.request(baseUrl + path, { method, headers: { 'x-test-user': username } }, (response) => {
          response.resume()
          response.on('end', () => resolve(response.statusCode))
        })
        request.on('error', reject)
        request.end()
      })
    }

    beforeEach(async () => {
      sinon.stub(Logger, 'warn')
      // In place of what the checks guard. Stubbed before the routes are made, because the routes bind them.
      sinon.stub(BackupController, 'create').callsFake((req, res) => res.sendStatus(200))
      sinon.stub(BackupController, 'download').callsFake((req, res) => res.sendStatus(200))

      const apiRouter = new ApiRouter({
        auth: new Auth(),
        apiCacheManager: new ApiCacheManager(),
        backupManager: { backups: [{ id: 'backup-1' }] }
      })
      const app = express()
      app.use((req, res, next) => {
        req.user = USERS[req.headers['x-test-user']]
        next()
      })
      app.use(apiRouter.router)
      server = await new Promise((resolve) => {
        const listening = app.listen(0, '127.0.0.1', () => resolve(listening))
      })
      baseUrl = `http://127.0.0.1:${server.address().port}`
    })

    afterEach(async () => {
      sinon.restore()
      await new Promise((resolve) => server.close(resolve))
    })

    it('should only let the root user create, download, restore or upload backups, or change their folder, while plugins are on', async () => {
      sinon.stub(PluginManager, 'enabled').value(true)

      expect(await requestAs('admin', 'POST', '/backups')).to.equal(403)
      expect(await requestAs('admin', 'GET', '/backups/backup-1/download')).to.equal(403)
      expect(await requestAs('admin', 'GET', '/backups/backup-1/apply')).to.equal(403)
      expect(await requestAs('admin', 'POST', '/backups/upload')).to.equal(403)
      expect(await requestAs('admin', 'PATCH', '/backups/path')).to.equal(403)
      expect(BackupController.create.called).to.equal(false)
      expect(BackupController.download.called).to.equal(false)

      expect(await requestAs('root', 'POST', '/backups')).to.equal(200)
      expect(await requestAs('root', 'GET', '/backups/backup-1/download')).to.equal(200)
    })

    it('should only let the root user change the authentication settings while plugins are on', async () => {
      sinon.stub(PluginManager, 'enabled').value(true)

      expect(await requestAs('admin', 'PATCH', '/auth-settings')).to.equal(403)
      // The root user gets past the check to the update, which refuses the empty body
      expect(await requestAs('root', 'PATCH', '/auth-settings')).to.equal(400)
    })

    it('should let admins create and download backups and change the authentication settings while plugins are off', async () => {
      sinon.stub(PluginManager, 'enabled').value(false)

      expect(await requestAs('admin', 'POST', '/backups')).to.equal(200)
      expect(await requestAs('admin', 'GET', '/backups/backup-1/download')).to.equal(200)
      expect(await requestAs('admin', 'PATCH', '/auth-settings')).to.equal(400)
    })
  })
})
