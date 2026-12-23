const { Request, Response, NextFunction } = require('express')
const Logger = require('../Logger')
const PluginManager = require('../managers/PluginManager')
const PluginRepositoryManager = require('../managers/PluginRepositoryManager')
const PluginSigningManager = require('../managers/PluginSigningManager')
const PluginInstallManager = require('../managers/PluginInstallManager')
const fs = require('../libs/fsExtra')
const { getFrameHeaders } = require('../utils/pluginFrames')

/**
 * @typedef RequestUserObject
 * @property {import('../models/User')} user
 *
 * @typedef {Request & RequestUserObject} RequestWithUser
 *
 * @typedef RequestPluginObject
 * @property {import('../managers/PluginManager').PluginEntry} plugin
 *
 * @typedef {RequestWithUser & RequestPluginObject} RequestWithPlugin
 */

/** Headers with the caller's credentials, which plugin routes do not get */
const CREDENTIAL_HEADERS = new Set(['authorization', 'cookie', 'x-refresh-token', 'proxy-authorization'])

/**
 * Send a PluginError as its HTTP status, anything else as a 500
 *
 * @param {Response} res
 * @param {Error & { status?: number }} error
 * @param {string} action for the log
 */
function sendError(res, error, action) {
  if (error instanceof PluginManager.PluginError) {
    return res.status(error.status).send(error.message)
  }
  Logger.error(`[PluginController] Failed to ${action}`, error)
  res.status(500).send(`Failed to ${action}`)
}

/**
 * Find a running plugin and one of its extensions that the user can use
 *
 * @param {RequestWithUser} req
 * @param {Response} res
 * @param {string} extensionName
 * @param {boolean} isPanel find a panel extension, otherwise an action extension
 * @returns {{ plugin: import('../managers/PluginManager').PluginEntry, extension: import('../utils/pluginManifest').PluginExtension }|null} null after sending an error
 */
function findExtension(req, res, extensionName, isPanel) {
  const plugin = PluginManager.getLoadedPlugin(req.params.id)
  if (!plugin) {
    res.sendStatus(404)
    return null
  }
  const extension = typeof extensionName === 'string' ? PluginManager.getExtension(plugin, extensionName) : null
  if (!extension || PluginManager.isPanelExtension(extension) !== isPanel) {
    res.status(404).send('Plugin extension not found')
    return null
  }
  if (!PluginManager.checkUserCanUseExtension(req.user, extension)) {
    Logger.warn(`[PluginController] User "${req.user.username}" attempted to use plugin extension "${extension.name}" restricted to ${extension.restrictToAccountTypes.join(', ')}`)
    res.sendStatus(403)
    return null
  }
  return { plugin, extension }
}

/**
 * Find a running plugin and one of its pages that the user can open
 *
 * @param {RequestWithUser} req
 * @param {Response} res
 * @returns {{ plugin: import('../managers/PluginManager').PluginEntry, page: import('../utils/pluginManifest').PluginPage }|null} null after sending an error
 */
function findPage(req, res) {
  const plugin = PluginManager.getLoadedPlugin(req.params.id)
  const page = plugin ? plugin.manifest.pages.find((p) => p.name === req.params.page) : null
  if (!page) {
    res.status(404).send('Plugin page not found')
    return null
  }
  if (!PluginManager.checkUserCanUsePage(req.user, page)) {
    Logger.warn(`[PluginController] User "${req.user.username}" attempted to open page "${page.name}" of plugin "${plugin.manifest.name}" that needs ${page.access}`)
    res.sendStatus(403)
    return null
  }
  return { plugin, page }
}

/**
 * The client's language code from a query or body: "lang", or "language" as the web app sent it before
 *
 * @param {Object} [source]
 * @returns {string|null}
 */
function getLanguage(source) {
  const value = source?.lang ?? source?.language
  return typeof value === 'string' ? value : null
}

class PluginController {
  constructor() {}

  /**
   * GET: /api/plugins
   * All plugins found in the plugins directories, including ones that are not running
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getAll(req, res) {
    res.json({
      pluginsPath: PluginManager.pluginsPath,
      devPluginsPath: PluginManager.devPluginsPath,
      // Development plugins reload when their files change
      devPluginsWatched: !!PluginManager.devWatcher,
      loadError: PluginManager.loadError,
      events: PluginManager.eventNames,
      // Node's permission model limits what plugins in their own process can read and write
      hasPermissionModel: PluginManager.hasPermissionModel,
      plugins: PluginManager.plugins.map((plugin) => PluginManager.toJSONForAdmin(plugin))
    })
  }

  /**
   * GET: /api/plugins/:id
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async getOne(req, res) {
    res.json(PluginManager.toJSONForAdmin(req.plugin))
  }

  /**
   * GET: /api/plugins/extensions?lang=de
   * Plugin extensions the user can use, with the plugins' strings in the language of the client (lang).
   * Clients load them again when they get the "plugins_updated" socket event.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getExtensions(req, res) {
    res.json({
      plugins: PluginManager.getPluginsForUser(req.user, { language: getLanguage(req.query) }),
      capabilities: PluginManager.getCapabilities()
    })
  }

  /**
   * GET: /api/plugins/user-settings
   * The user's settings for the running plugins that have settings for users. Password values are left out.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getUserSettings(req, res) {
    res.json({
      plugins: await PluginManager.getUserSettings(req.user)
    })
  }

  /**
   * POST: /api/plugins/:id/user-config
   * Save the user's own settings for a running plugin.
   * Body: { config: Object }
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async updateUserConfig(req, res) {
    const plugin = PluginManager.getLoadedPlugin(req.params.id)
    if (!plugin?.manifest.userConfig) return res.sendStatus(404)

    const result = await PluginManager.saveUserConfig(plugin, req.user, req.body?.config)
    if (result.errors?.length) {
      return res.status(400).send(result.errors.join('\n'))
    }
    if (!result.success) {
      if (result.timedOut) return res.status(504).send('The plugin took too long to save your settings')
      if (result.threw) return res.status(500).send('Plugin failed to save your settings')
      return res.status(400).send(result.message || 'Plugin rejected your settings')
    }

    const settings = (await PluginManager.getUserSettings(req.user)).find((p) => p.id === plugin.manifest.id) || null
    res.json({
      message: result.message,
      plugin: settings
    })
  }

  /**
   * POST: /api/plugins/:id/config
   * Body: { config: Object }
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async updateConfig(req, res) {
    const result = await PluginManager.saveConfig(req.plugin, req.body?.config)
    if (result.errors?.length) {
      return res.status(400).send(result.errors.join('\n'))
    }
    if (!result.success) {
      if (result.timedOut) return res.status(504).send('The plugin took too long to save its settings')
      if (result.threw) return res.status(500).send('Plugin failed to save config')
      return res.status(400).send(result.message || 'Plugin rejected config')
    }

    res.json({
      message: result.message,
      plugin: PluginManager.toJSONForAdmin(req.plugin)
    })
  }

  /**
   * POST: /api/plugins/:id/action
   * Run a plugin extension action. Available to all users unless the extension restricts account types.
   * Body: { extension: string, entityId: string, data?: Object }
   *
   * entityId is the id of what the action is used on: the library item for "item.*" targets,
   * the podcast episode for "episode.actions", the library for "library.toolbar.actions",
   * the series for "series.actions" and the author for "author.actions". The user must have access to it.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async runAction(req, res) {
    const { extension: extensionName, entityId, data } = req.body || {}
    const found = findExtension(req, res, extensionName, false)
    if (!found) return
    const { plugin, extension } = found

    let entity = null
    try {
      entity = await PluginManager.getExtensionEntity(req.user, extension, entityId)
    } catch (error) {
      return sendError(res, error, 'find what the plugin action is for')
    }

    const result = await PluginManager.runAction(plugin, extension, { user: req.user, ...entity.models }, data, entity.json)
    if (result.errors?.length) {
      return res.status(400).send(result.errors.join('\n'))
    }
    if (!result.success) {
      if (result.timedOut) return res.status(504).send('The plugin took too long to respond')
      if (result.threw) return res.status(500).send('Plugin action failed')
      return res.status(400).send(result.message || 'Plugin action failed')
    }

    res.json({
      message: result.message
    })
  }

  /**
   * GET: /api/plugins/:id/panels/:extension?entityId=
   * Content of an item page panel. entityId is the library item id, the user must have access to it.
   * Responds with { panel: null } when the plugin has nothing to show.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getPanel(req, res) {
    const found = findExtension(req, res, req.params.extension, true)
    if (!found) return
    const { plugin, extension } = found

    let entity = null
    try {
      entity = await PluginManager.getExtensionEntity(req.user, extension, req.query.entityId)
    } catch (error) {
      return sendError(res, error, 'find what the plugin panel is for')
    }

    const result = await PluginManager.getPanel(plugin, extension, req.user, entity.json)
    if (result.error) return res.status(result.status).send(result.error)
    res.json({ panel: result.panel })
  }

  /**
   * GET: /api/plugins/:id/pages/:page?lang=de
   * Content of a plugin page, from the plugin's onPage hook. lang is the language code of the client, e.g. "de".
   * "language" is accepted too.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getPage(req, res) {
    const found = findPage(req, res)
    if (!found) return
    const { plugin, page } = found
    const result = await PluginManager.getPageContent(plugin, page, req.user, { language: getLanguage(req.query) })
    if (result.error) return res.status(result.status).send(result.error)
    res.json({
      plugin: { id: plugin.manifest.id, name: plugin.manifest.name },
      page: { name: page.name, label: page.label, labelKey: page.labelKey || null, icon: page.icon || null },
      content: result.content
    })
  }

  /**
   * POST: /api/plugins/:id/pages/:page/action
   * Submit a form, click a button or a row action on a plugin page.
   * Body: { action: string, rowId?: string, values?: Object, lang?: string }, "language" is accepted for lang too
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async runPageAction(req, res) {
    const found = findPage(req, res)
    if (!found) return
    const { plugin, page } = found
    const body = req.body || {}
    const result = await PluginManager.runPageAction(plugin, page, req.user, { action: body.action, rowId: body.rowId, values: body.values, language: getLanguage(body) })
    if (result.status) return res.status(result.status).send(result.error)
    if (result.errors?.length) return res.status(400).send(result.errors.join('\n'))
    if (!result.success) {
      if (result.timedOut) return res.status(504).send('The plugin took too long to respond')
      if (result.threw) return res.status(500).send('Plugin page action failed')
      return res.status(400).send(result.message || 'Plugin page action failed')
    }
    res.json({ message: result.message })
  }

  /**
   * GET: /api/plugins/:id/logs?after=
   * Recent log lines of the plugin, oldest first: what the plugin logged, what its process printed,
   * and what the server logged about it. `after` returns only lines with a higher id.
   * Admins get new lines in "plugin_log" socket events after sending the "plugin_log_listen" socket event with the plugin id.
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async getLogs(req, res) {
    const after = Number(req.query.after)
    res.json({
      entries: PluginManager.logs.get(req.plugin.manifest.id, { after: Number.isSafeInteger(after) && after > 0 ? after : 0 }),
      maxEntries: PluginManager.logs.maxEntries
    })
  }

  /**
   * DELETE: /api/plugins/:id/logs
   * Clear the plugin's recent log lines. The server log keeps them.
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async clearLogs(req, res) {
    PluginManager.logs.clear(req.plugin.manifest.id)
    res.sendStatus(200)
  }

  /**
   * POST: /api/plugins/:id/jobs/:jobName/run
   * Run a scheduled job now. Responds once the job has started, with the job and its state.
   * Admins get a "plugin_job_updated" socket event when it finishes.
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async runJob(req, res) {
    try {
      const finished = PluginManager.startJob(req.plugin, req.params.jobName, { trigger: 'manual', user: req.user })
      // Failures of the job itself are logged and saved as its last run
      finished.catch((error) => Logger.error(`[PluginController] Job "${req.params.jobName}" of plugin "${req.plugin.manifest.name}" failed`, error))
      const job = req.plugin.manifest.jobs.find((j) => j.name === req.params.jobName)
      res.status(202).json({ job: PluginManager.getJobJSON(req.plugin, job) })
    } catch (error) {
      sendError(res, error, 'run plugin job')
    }
  }

  /**
   * ALL: /api/plugins/:id/routes/*
   * API routes of plugins, from the "routes" in their manifest. Each route says who can call it:
   * any user, admins or the root user. Clients like Home Assistant or n8n can call them with an API key.
   * The plugin's onRequest hook returns the status and the JSON body of the response.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async handleRoute(req, res) {
    const match = /^\/plugins\/([^/]+)\/routes(\/.*)?$/.exec(req.path)
    const plugin = match ? PluginManager.getLoadedPlugin(match[1]) : null
    if (!plugin) return res.sendStatus(404)

    const path = match[2] || '/'
    const found = PluginManager.matchRoute(plugin, req.method, path)
    if (!found) return res.status(404).send('Plugin route not found')
    const { route, params } = found
    if (!PluginManager.checkUserCanUseRoute(req.user, route)) {
      Logger.warn(`[PluginController] User "${req.user.username}" attempted to use plugin route ${route.method} ${route.path} of "${plugin.manifest.name}" that needs ${route.access}`)
      return res.sendStatus(403)
    }

    // Plugins never see the caller's credentials: the server also accepts a token in the query
    /** @type {Object<string, string>} */
    const headers = {}
    for (const [name, value] of Object.entries(req.headers)) {
      if (CREDENTIAL_HEADERS.has(name) || typeof value !== 'string') continue
      headers[name] = value
    }
    const query = JSON.parse(JSON.stringify(req.query || {}))
    delete query.token
    /** @type {import('../managers/PluginManager').PluginRouteRequest} */
    const request = {
      method: req.method,
      path,
      route: route.path,
      params,
      query,
      body: req.body === undefined ? null : JSON.parse(JSON.stringify(req.body)),
      headers
    }
    const result = await PluginManager.handleRequest(plugin, route, req.user, request)
    if (result.error) return res.status(result.status).send(result.error)
    if (result.json === null) return res.sendStatus(result.status)
    res.status(result.status).type('application/json').send(result.json)
  }

  /**
   * POST: /api/plugins/:id/enable
   * Approve the plugin files (if new or changed) and start the plugin. Root only.
   * Body: { hash?: string } the hash of the files shown to the user, needed to approve them
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async enable(req, res) {
    try {
      const plugin = await PluginManager.enablePlugin(req.params.id, { hash: req.body?.hash ?? null })
      res.json({ plugin: PluginManager.toJSONForAdmin(plugin) })
    } catch (error) {
      sendError(res, error, 'enable plugin')
    }
  }

  /**
   * POST: /api/plugins/:id/disable
   * Root only
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async disable(req, res) {
    try {
      const plugin = await PluginManager.disablePlugin(req.params.id)
      res.json({ plugin: PluginManager.toJSONForAdmin(plugin) })
    } catch (error) {
      sendError(res, error, 'disable plugin')
    }
  }

  /**
   * POST: /api/plugins/:id/reload
   * Stop the plugin, read its files again and start it if it is approved and enabled. Root only
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async reload(req, res) {
    try {
      const plugin = await PluginManager.reloadPlugin(req.params.id)
      res.json({ plugin: PluginManager.toJSONForAdmin(plugin) })
    } catch (error) {
      sendError(res, error, 'reload plugin')
    }
  }

  /**
   * DELETE: /api/plugins/:id?deleteData=1
   * Stop the plugin and delete its folder. With deleteData its settings and storage are deleted too. Root only
   *
   * @param {RequestWithPlugin} req
   * @param {Response} res
   */
  async uninstall(req, res) {
    try {
      await PluginManager.uninstallPlugin(req.params.id, { deleteData: req.query.deleteData === '1' })
      res.sendStatus(200)
    } catch (error) {
      sendError(res, error, 'uninstall plugin')
    }
  }

  /**
   * POST: /api/plugins/reload
   * Stop all plugins and read the plugin folders again. Root only
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async reloadAll(req, res) {
    try {
      await PluginManager.reloadAll()
      res.json({
        loadError: PluginManager.loadError,
        plugins: PluginManager.plugins.map((plugin) => PluginManager.toJSONForAdmin(plugin))
      })
    } catch (error) {
      sendError(res, error, 'reload plugins')
    }
  }

  /**
   * GET: /api/plugins/repositories
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getRepositories(req, res) {
    res.json({
      repositories: await PluginRepositoryManager.getRepositoriesJSON()
    })
  }

  /**
   * POST: /api/plugins/repositories
   * Body: { url: string } URL of the repository index. Root only
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async addRepository(req, res) {
    try {
      await PluginRepositoryManager.addRepository(req.body?.url)
      res.json({
        repositories: await PluginRepositoryManager.getRepositoriesJSON()
      })
    } catch (error) {
      sendError(res, error, 'add plugin repository')
    }
  }

  /**
   * DELETE: /api/plugins/repositories/:repositoryId
   * Root only
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async removeRepository(req, res) {
    try {
      await PluginRepositoryManager.removeRepository(req.params.repositoryId)
      res.json({
        repositories: await PluginRepositoryManager.getRepositoriesJSON()
      })
    } catch (error) {
      sendError(res, error, 'remove plugin repository')
    }
  }

  /**
   * GET: /api/plugins/signing
   * Whether plugins must be signed, and the publisher keys the root user trusts
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getSigning(req, res) {
    res.json(await PluginSigningManager.toJSON())
  }

  /**
   * PATCH: /api/plugins/signing
   * Body: { requireSignatures: boolean }. Root only
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async updateSigning(req, res) {
    try {
      await PluginSigningManager.setRequireSignatures(req.body?.requireSignatures)
      res.json(await PluginSigningManager.toJSON())
    } catch (error) {
      sendError(res, error, 'update plugin signing settings')
    }
  }

  /**
   * POST: /api/plugins/signing/keys
   * Body: { publicKey: string, name: string }. Root only
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async addTrustedKey(req, res) {
    try {
      await PluginSigningManager.addTrustedKey({ publicKey: req.body?.publicKey, name: req.body?.name })
      res.json(await PluginSigningManager.toJSON())
    } catch (error) {
      sendError(res, error, 'add trusted key')
    }
  }

  /**
   * DELETE: /api/plugins/signing/keys/:keyId
   * keyId: the key id without spaces. Root only
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async removeTrustedKey(req, res) {
    try {
      await PluginSigningManager.removeTrustedKey(req.params.keyId)
      res.json(await PluginSigningManager.toJSON())
    } catch (error) {
      sendError(res, error, 'remove trusted key')
    }
  }

  /**
   * GET: /api/plugins/catalog?refresh=1
   * Plugins in all repositories
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getCatalog(req, res) {
    try {
      res.json(await PluginRepositoryManager.getCatalog({ refresh: req.query.refresh === '1' }))
    } catch (error) {
      sendError(res, error, 'load plugin catalog')
    }
  }

  /**
   * POST: /api/plugins/install
   * Body: { repositoryId: string, pluginId: string, version?: string, permissions?: Object }
   * Download a plugin from a repository, install or update it, approve it and start it. Root only.
   * permissions: the permissions of the release shown to the user. A plugin that needs other permissions
   * is installed but waits for approval (needsApproval in the response).
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async install(req, res) {
    const { repositoryId, pluginId, version, permissions } = req.body || {}
    try {
      const { plugin, message, needsApproval } = await PluginRepositoryManager.installPlugin({ repositoryId, pluginId, version: version ?? null, permissions: permissions ?? null })
      res.json({
        message,
        needsApproval,
        plugin: PluginManager.toJSONForAdmin(plugin)
      })
    } catch (error) {
      sendError(res, error, 'install plugin')
    }
  }

  /**
   * POST: /api/plugins/install/url
   * Body: { url: string }
   * Download a plugin zip from a link and check it, without installing it. Root only.
   * Returns { staged }: the plugin's name, version and permissions. Install it with POST /api/plugins/install/staged/:stagedId.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async stageFromUrl(req, res) {
    try {
      const staged = await PluginInstallManager.stageFromUrl(req.body?.url)
      res.json({ staged: PluginInstallManager.toStagedJSON(staged) })
    } catch (error) {
      sendError(res, error, 'download plugin')
    }
  }

  /**
   * POST: /api/plugins/install/upload
   * Multipart form with the plugin zip in the "file" field. Checks the plugin without installing it. Root only.
   * Returns { staged }, as POST /api/plugins/install/url does.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async stageFromUpload(req, res) {
    const file = req.files?.file
    const files = Object.values(req.files || {}).flat()
    try {
      if (Array.isArray(file) || files.length > 1) throw new PluginManager.PluginError(400, 'Upload one plugin zip file')
      const staged = await PluginInstallManager.stageFromUpload(file)
      res.json({ staged: PluginInstallManager.toStagedJSON(staged) })
    } catch (error) {
      sendError(res, error, 'upload plugin')
    } finally {
      // Remove any other uploaded files
      for (const other of files) {
        if (other !== file && other?.tempFilePath) await fs.remove(other.tempFilePath).catch(() => {})
      }
    }
  }

  /**
   * POST: /api/plugins/install/staged/:stagedId
   * Body: { permissions?: Object }
   * Install or update a plugin from POST /api/plugins/install/url or /upload, approve it and start it. Root only.
   * permissions: the permissions shown to the user. A plugin that needs other permissions is installed
   * but waits for approval (needsApproval in the response).
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async installStaged(req, res) {
    try {
      const { plugin, message, needsApproval } = await PluginInstallManager.installStaged(req.params.stagedId, req.body?.permissions ?? null)
      res.json({
        message,
        needsApproval,
        plugin: PluginManager.toJSONForAdmin(plugin)
      })
    } catch (error) {
      sendError(res, error, 'install plugin')
    }
  }

  /**
   * DELETE: /api/plugins/install/staged/:stagedId
   * Remove a plugin from POST /api/plugins/install/url or /upload without installing it. Root only.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async discardStaged(req, res) {
    const removed = await PluginInstallManager.discard(req.params.stagedId)
    res.sendStatus(removed ? 200 : 404)
  }

  /**
   * GET: /plugin-frames/:pluginId/:token/*
   * A file of a plugin's HTML page, loaded by the sandboxed frame the web app shows the page in.
   * Not under /api: the frame has no credentials, so the signed token in the URL names the user and the page.
   * Every file is sent with a "sandbox" Content-Security-Policy, see server/utils/pluginFrames.js.
   *
   * @param {Request} req
   * @param {Response} res
   */
  async serveFrameFile(req, res) {
    if (!PluginManager.enabled) return res.sendStatus(404)
    const file = await PluginManager.getFrameFile(req.params.pluginId, req.params.token, req.params[0])
    if (!file) return res.sendStatus(404)
    res.set({ ...getFrameHeaders({ allowIframe: global.ServerSettings.allowIframe }), 'Content-Type': file.contentType })
    // The path is checked: it is in the plugin's "ui" folder. Its parent folders may have names starting with "."
    res.sendFile(file.path, { dotfiles: 'allow' }, (error) => {
      if (error && !res.headersSent) res.sendStatus(404)
    })
  }

  /**
   * Plugins must be enabled (env ALLOW_PLUGINS=1)
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  checkEnabled(req, res, next) {
    if (!PluginManager.enabled) {
      return res.status(404).send('Plugins are not enabled')
    }
    next()
  }

  /**
   * Middleware that requires admin or up.
   * If id param then add req.plugin (a plugin with a valid manifest, running or not)
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  async adminMiddleware(req, res, next) {
    if (!req.user.isAdminOrUp) {
      Logger.warn(`[PluginController] Non-admin user "${req.user.username}" attempted access route "${req.path}"`)
      return res.sendStatus(403)
    }

    if (req.params.id) {
      req.plugin = PluginManager.getPlugin(req.params.id)
      if (!req.plugin) {
        return res.sendStatus(404)
      }
    }

    next()
  }

  /**
   * Middleware that requires the root user. Installing, approving, enabling and removing plugins
   * decides what code runs on the server, so only root can do it.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  rootMiddleware(req, res, next) {
    if (!req.user.isRoot) {
      Logger.warn(`[PluginController] Non-root user "${req.user.username}" attempted access route "${req.path}"`)
      return res.sendStatus(403)
    }
    next()
  }
}
module.exports = new PluginController()
