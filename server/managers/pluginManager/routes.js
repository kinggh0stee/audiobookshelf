const Logger = require('../../Logger')
const { normalizeRouteResponse, normalizeMetadataMatches } = require('../../utils/pluginResults')
const { METADATA_PROVIDER_PREFIX } = require('./shared')

/**
 * @typedef {import('../PluginManager').PluginRoute} PluginRoute
 * @typedef {import('../PluginManager').PluginRouteRequest} PluginRouteRequest
 * @typedef {import('../PluginManager').PluginEntry} PluginEntry
 */

/** API routes and metadata providers of plugins. The methods are added to PluginManager. */
class PluginManagerRoutes {
  /**
   * Find the route of a plugin that matches a request. Routes are matched in the order of the manifest.
   *
   * @param {PluginEntry} plugin
   * @param {string} method
   * @param {string} path the path after /api/plugins/{id}/routes, still URL encoded
   * @returns {{ route: PluginRoute, params: Object<string, string> }|null}
   */
  matchRoute(plugin, method, path) {
    let requestPath = path || '/'
    if (requestPath.length > 1 && requestPath.endsWith('/')) requestPath = requestPath.slice(0, -1)
    const requestSegments = requestPath.split('/').slice(1)
    for (const route of plugin.manifest.routes) {
      if (route.method !== method) continue
      const routeSegments = route.path.split('/').slice(1)
      if (routeSegments.length !== requestSegments.length) continue
      /** @type {Object<string, string>} */
      const params = {}
      const isMatch = routeSegments.every((routeSegment, index) => {
        let segment
        try {
          segment = decodeURIComponent(requestSegments[index])
        } catch {
          return false
        }
        if (routeSegment.startsWith(':')) {
          if (!segment) return false
          params[routeSegment.slice(1)] = segment
          return true
        }
        return routeSegment === segment
      })
      if (isMatch) return { route, params }
    }
    return null
  }

  /**
   * @param {import('../../models/User')} user
   * @param {PluginRoute} route
   * @returns {boolean}
   */
  checkUserCanUseRoute(user, route) {
    if (route.access === 'root') return user.isRoot
    if (route.access === 'admin') return user.isAdminOrUp
    return route.access === 'user'
  }

  /**
   * Handle a request to an API route of a plugin with its onRequest hook
   *
   * @param {PluginEntry} plugin
   * @param {PluginRoute} route
   * @param {import('../../models/User')} user
   * @param {PluginRouteRequest} request
   * @returns {Promise<{ status: number, json: string|null } | { status: number, error: string }>}
   */
  async handleRequest(plugin, route, user, request) {
    const result = await this.runHook(plugin, 'onRequest', await this.getUserContext(plugin, user), [request])
    if (!result.ok) {
      return result.timedOut ? { status: 504, error: 'The plugin took too long to respond' } : { status: 500, error: 'Plugin route failed' }
    }
    const response = normalizeRouteResponse(result.value)
    if (response.error) {
      this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" returned an invalid response for ${route.method} ${route.path}: ${response.error}`)
      return { status: 500, error: 'Plugin route returned an invalid response' }
    }
    return { status: response.status, json: response.json }
  }

  /**
   * @param {PluginEntry} plugin
   * @param {import('../../utils/pluginManifest').PluginMetadataProvider} provider
   * @returns {string} the provider id used in metadata searches, e.g. "plugin-{pluginId}-{providerName}"
   */
  getMetadataProviderSlug(plugin, provider) {
    return `${METADATA_PROVIDER_PREFIX}${plugin.manifest.id}-${provider.name}`
  }

  /**
   * @param {string} [mediaType]
   * @returns {{ value: string, text: string }[]} metadata providers of running plugins
   */
  getMetadataProviders(mediaType = 'book') {
    return this.loadedPlugins.flatMap((plugin) => plugin.manifest.metadataProviders.filter((provider) => provider.mediaType === mediaType).map((provider) => ({ value: this.getMetadataProviderSlug(plugin, provider), text: provider.label })))
  }

  /**
   * @param {string} slug
   * @returns {boolean} the slug is the id of a plugin metadata provider, running or not
   */
  isMetadataProviderSlug(slug) {
    return typeof slug === 'string' && slug.startsWith(METADATA_PROVIDER_PREFIX)
  }

  /**
   * @param {string} slug
   * @returns {{ plugin: PluginEntry, provider: import('../../utils/pluginManifest').PluginMetadataProvider }|null} the provider, if its plugin is running
   */
  getMetadataProvider(slug) {
    if (!this.isMetadataProviderSlug(slug)) return null
    const rest = slug.slice(METADATA_PROVIDER_PREFIX.length)
    const plugin = this.getLoadedPlugin(rest.slice(0, 36))
    const provider = plugin && rest[36] === '-' ? plugin.manifest.metadataProviders.find((p) => p.name === rest.slice(37)) : null
    return provider ? { plugin, provider } : null
  }

  /**
   * Search a plugin metadata provider for books
   *
   * @param {string} slug
   * @param {{ title: string, author?: string|null, isbn?: string|null, asin?: string|null }} query
   * @param {Object} [options]
   * @param {number} [options.timeoutMs]
   * @returns {Promise<Object[]>} matches in the format of custom metadata providers. Empty when the search fails.
   */
  async searchMetadata(slug, query, { timeoutMs = this.hookTimeoutMs } = {}) {
    const found = this.getMetadataProvider(slug)
    if (!found) {
      Logger.warn(`[PluginManager] Metadata provider "${slug}" is not available. Is its plugin running?`)
      return []
    }
    const { plugin, provider } = found
    // Only text reaches the plugin. The cover search passes its options where the ISBN goes.
    const toText = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null)
    const searchQuery = { title: toText(query.title) || '', author: toText(query.author), isbn: toText(query.isbn), asin: toText(query.asin), mediaType: provider.mediaType }
    const result = await this.runHook(plugin, 'onMetadataSearch', {}, [provider.name, searchQuery], { timeoutMs })
    if (!result.ok) return []
    const { matches, error } = normalizeMetadataMatches(result.value)
    if (error) this.logPlugin(plugin, 'error', `Plugin "${plugin.manifest.name}" metadata provider "${provider.name}": ${error}`)
    return matches
  }
}

module.exports = PluginManagerRoutes
