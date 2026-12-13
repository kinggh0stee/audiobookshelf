const Database = require('../Database')
const libraryItemsBookFilters = require('./queries/libraryItemsBookFilters')
const { PluginError } = require('./pluginError')

/**
 * @typedef PluginExtensionEntity What a plugin extension is used on
 * @property {Object} models database models, passed to plugins without "apiVersion": 1
 * @property {Object} json the same as plain JSON, passed to plugins with "apiVersion": 1
 */

/**
 * Find the library item, podcast episode, library, series or author an extension is used on,
 * and check that the user can access it.
 *
 * @param {import('../models/User')} user
 * @param {string} target the extension target, e.g. "series.actions"
 * @param {*} entityId
 * @returns {Promise<PluginExtensionEntity>}
 * @throws {PluginError} 400 without an entityId, 404 when not found, 403 or 404 when the user cannot access it
 */
async function getExtensionEntity(user, target, entityId) {
  if (typeof entityId !== 'string' || !entityId) {
    throw new PluginError(400, 'entityId is required')
  }

  if (target.startsWith('item.')) {
    const libraryItem = await Database.libraryItemModel.getExpandedById(entityId)
    if (!libraryItem?.media) throw new PluginError(404, 'Library item not found')
    if (!user.checkCanAccessLibraryItem(libraryItem)) throw new PluginError(403, 'You cannot access this library item')
    return {
      models: { libraryItem },
      json: { libraryItem: libraryItem.toOldJSONExpanded() }
    }
  }

  if (target === 'episode.actions') {
    const episode = await Database.podcastEpisodeModel.findByPk(entityId, { attributes: ['id', 'podcastId'] })
    const libraryItemRecord = episode ? await Database.libraryItemModel.findOne({ where: { mediaId: episode.podcastId }, attributes: ['id'] }) : null
    const libraryItem = libraryItemRecord ? await Database.libraryItemModel.getExpandedById(libraryItemRecord.id) : null
    const episodeModel = libraryItem?.media?.podcastEpisodes?.find((e) => e.id === entityId)
    if (!episodeModel || !user.checkCanAccessLibraryItem(libraryItem)) throw new PluginError(404, 'Podcast episode not found')
    return {
      models: { libraryItem, episode: episodeModel },
      json: { libraryItem: libraryItem.toOldJSONExpanded(), episode: episodeModel.toOldJSONExpanded(libraryItem.id) }
    }
  }

  if (target === 'library.toolbar.actions') {
    const library = await Database.libraryModel.findByIdWithFolders(entityId)
    if (!library || !user.checkCanAccessLibrary(library.id)) throw new PluginError(404, 'Library not found')
    return {
      models: { library },
      json: { library: library.toOldJSON() }
    }
  }

  if (target === 'series.actions') {
    const series = await Database.seriesModel.findByPk(entityId)
    if (!series || !user.checkCanAccessLibrary(series.libraryId)) throw new PluginError(404, 'Series not found')
    // Users with restricted access only see series with books they can access
    const libraryItems = await libraryItemsBookFilters.getLibraryItemsForSeries(series, user)
    if (!libraryItems.length) throw new PluginError(404, 'Series not found')
    return {
      models: { series },
      json: { series: series.toOldJSON(), libraryItemIds: libraryItems.map((libraryItem) => libraryItem.id) }
    }
  }

  if (target === 'author.actions') {
    const author = await Database.authorModel.findByPk(entityId)
    if (!author || !user.checkCanAccessLibrary(author.libraryId)) throw new PluginError(404, 'Author not found')
    return {
      models: { author },
      json: { author: author.toOldJSON() }
    }
  }

  throw new PluginError(400, `Unknown extension target "${target}"`)
}

module.exports = { getExtensionEntity }
