const { Request, Response, NextFunction } = require('express')
const Logger = require('../Logger')
const Database = require('../Database')
const PluginManager = require('../managers/PluginManager')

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

class PluginController {
  constructor() {}

  /**
   * GET: /api/plugins
   * All plugins found in the plugins directory, including ones that failed to load
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async getAll(req, res) {
    res.json({
      pluginsPath: PluginManager.pluginsPath,
      loadError: PluginManager.loadError,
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
      if (result.threw) return res.status(500).send('Plugin action failed')
      return res.status(400).send(result.message || 'Plugin action failed')
    }

    res.json({
      message: result.message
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
   * If id param then add req.plugin (must be loaded)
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
      req.plugin = PluginManager.getLoadedPlugin(req.params.id)
      if (!req.plugin) {
        return res.sendStatus(404)
      }
    }

    next()
  }
}
module.exports = new PluginController()
