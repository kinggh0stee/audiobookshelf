const { Request, Response, NextFunction } = require('express')
const Logger = require('../Logger')
const Database = require('../Database')
const PluginManager = require('../managers/PluginManager')
const PluginRepositoryManager = require('../managers/PluginRepositoryManager')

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
      loadError: PluginManager.loadError,
      events: PluginManager.eventNames,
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
   * GET: /api/plugins/extensions
   * Plugin extensions the user can use. Clients load them again when they get the "plugins_updated" socket event.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getExtensions(req, res) {
    res.json({
      plugins: PluginManager.getPluginsForUser(req.user)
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
   * Body: { extension: string, entityId?: string, data?: Object }
   *
   * For "item.detail.actions" extensions entityId is the library item id,
   * the user must have access to the library item.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async runAction(req, res) {
    const plugin = PluginManager.getLoadedPlugin(req.params.id)
    if (!plugin) return res.sendStatus(404)

    const { extension: extensionName, entityId, data } = req.body || {}
    const extension = typeof extensionName === 'string' ? PluginManager.getExtension(plugin, extensionName) : null
    if (!extension) {
      return res.status(404).send('Plugin extension not found')
    }

    if (!PluginManager.checkUserCanUseExtension(req.user, extension)) {
      Logger.warn(`[PluginController] User "${req.user.username}" attempted to use plugin extension "${extension.name}" restricted to ${extension.restrictToAccountTypes.join(', ')}`)
      return res.sendStatus(403)
    }

    /** @type {import('../managers/PluginManager').PluginActionContextProps} */
    const actionContext = { user: req.user }
    if (extension.target.startsWith('item.')) {
      if (typeof entityId !== 'string' || !entityId) {
        return res.status(400).send('entityId is required')
      }
      const libraryItem = await Database.libraryItemModel.getExpandedById(entityId)
      if (!libraryItem?.media) return res.sendStatus(404)
      if (!req.user.checkCanAccessLibraryItem(libraryItem)) {
        return res.sendStatus(403)
      }
      actionContext.libraryItem = libraryItem
    }

    const result = await PluginManager.runAction(plugin, extension, actionContext, data)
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
   * Body: { repositoryId: string, pluginId: string, version?: string }
   * Download a plugin from a repository, install or update it, approve it and start it. Root only
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async install(req, res) {
    const { repositoryId, pluginId, version } = req.body || {}
    try {
      const { plugin, message } = await PluginRepositoryManager.installPlugin({ repositoryId, pluginId, version: version ?? null })
      res.json({
        message,
        plugin: PluginManager.toJSONForAdmin(plugin)
      })
    } catch (error) {
      sendError(res, error, 'install plugin')
    }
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
