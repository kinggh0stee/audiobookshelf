const { expect } = require('chai')
const sinon = require('sinon')
const http = require('http')
const express = require('express')

const ApiRouter = require('../../../server/routers/ApiRouter')
const PluginController = require('../../../server/controllers/PluginController')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')
const PluginManager = require('../../../server/managers/PluginManager')
const Auth = require('../../../server/Auth')
const Logger = require('../../../server/Logger')

const USERS = {
  user: { id: 'user-id', username: 'user', isAdminOrUp: false, isRoot: false },
  admin: { id: 'admin-id', username: 'admin', isAdminOrUp: true, isRoot: false },
  root: { id: 'root-id', username: 'root', isAdminOrUp: true, isRoot: true }
}

// What the checks before plugin routes guard, and routes that must reach it: [method, path, who can use it]
const PLUGIN_ROUTES = [
  ['GET', '/plugins', 'admin'],
  ['GET', '/plugins/extensions', 'user'],
  ['POST', '/plugins/install', 'root'],
  ['POST', '/plugins/install/url', 'root'],
  ['PATCH', '/plugins/signing', 'root'],
  ['POST', '/plugins/p1/config', 'admin'],
  ['POST', '/plugins/p1/enable', 'root'],
  ['DELETE', '/plugins/p1', 'root'],
  ['POST', '/plugins/p1/action', 'user'],
  ['GET', '/plugins/p1/panels/info', 'user'],
  ['POST', '/plugins/p1/user-config', 'user'],
  ['POST', '/plugins/p1/jobs/sync/run', 'admin'],
  ['GET', '/plugins/p1/logs', 'admin'],
  ['GET', '/plugins/p1/pages/main', 'user'],
  // Each route in a plugin's manifest says who can use it, which handleRoute checks. Its path can look like another route.
  ['GET', '/plugins/p1/routes/jobs/sync/run', 'user'],
  ['DELETE', '/plugins/p1/routes', 'user']
]
const PLUGIN_HANDLERS = ['getAll', 'getExtensions', 'install', 'stageFromUrl', 'updateSigning', 'updateConfig', 'enable', 'uninstall', 'runAction', 'getPanel', 'updateUserConfig', 'runJob', 'getLogs', 'getPage', 'handleRoute']

describe('ApiRouter', () => {
  describe('routes for plugins', () => {
    let server
    let baseUrl

    /**
     * @param {'user'|'admin'|'root'} username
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
      for (const name of PLUGIN_HANDLERS) sinon.stub(PluginController, name).callsFake((req, res) => res.sendStatus(200))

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

    it('should check who can use each plugin route', async () => {
      sinon.stub(PluginManager, 'enabled').value(true)
      // Finds the plugin for routes with an id
      sinon.stub(PluginManager, 'getPlugin').returns({ manifest: { id: 'p1', name: 'p1' }, status: 'running' })
      const roles = ['user', 'admin', 'root']
      for (const [method, path, minimumRole] of PLUGIN_ROUTES) {
        for (const role of roles) {
          expect(await requestAs(role, method, path), `${role} ${method} ${path}`).to.equal(roles.indexOf(role) >= roles.indexOf(minimumRole) ? 200 : 403)
        }
      }
      for (const name of PLUGIN_HANDLERS) expect(PluginController[name].called, name).to.equal(true)
    })

    it('should not have plugin routes while plugins are off', async () => {
      sinon.stub(PluginManager, 'enabled').value(false)
      for (const [method, path] of PLUGIN_ROUTES) expect(await requestAs('root', method, path), `${method} ${path}`).to.equal(404)
      for (const name of PLUGIN_HANDLERS) expect(PluginController[name].called, name).to.equal(false)
    })
  })
})
