const { setImmediate } = require('timers')
const Logger = require('../../Logger')
const Database = require('../../Database')
const SocketAuthority = require('../../SocketAuthority')
const ServerEvents = require('../../ServerEvents')
const TaskManager = require('../TaskManager')
const ShareManager = require('../ShareManager')
const RssFeedManager = require('../RssFeedManager')
const { PANEL_EXTENSION_TARGETS } = require('../../utils/pluginManifest')
const { createPluginApiV1 } = require('../../utils/pluginApi')

/**
 * @typedef {import('../PluginManager').PluginManifest} PluginManifest
 * @typedef {import('../PluginManager').PluginModule} PluginModule
 * @typedef {import('../PluginManager').PluginContext} PluginContext
 * @typedef {import('../PluginManager').PluginEntry} PluginEntry
 */

/** Running plugins: inside the server or in their own process, their context and server events. The methods are added to PluginManager. */
class PluginManagerProcess {
  /**
   * @param {PluginManifest} manifest
   * @param {PluginModule} pluginModule
   * @returns {string|null} why the plugin code cannot run what the manifest has
   */
  getMissingHook(manifest, pluginModule) {
    /** @type {[string, boolean, string][]} hook, whether the manifest needs it, what needs it */
    const needs = [
      ['onAction', manifest.extensions.some((ext) => !PANEL_EXTENSION_TARGETS.includes(ext.target)), 'action extensions'],
      ['onPanel', manifest.extensions.some((ext) => PANEL_EXTENSION_TARGETS.includes(ext.target)), 'panel extensions'],
      ['onJob', manifest.jobs.length > 0, 'jobs'],
      ['onRequest', manifest.routes.length > 0, 'routes'],
      ['onMetadataSearch', manifest.metadataProviders.length > 0, 'metadata providers']
    ]
    for (const [hook, isNeeded, what] of needs) {
      if (isNeeded && typeof pluginModule[hook] !== 'function') {
        return `index.js must export an "${hook}" function when the manifest has ${what}`
      }
    }
    return null
  }

  /**
   * Subscribe a plugin to a server event. Handlers run after the event, each with its own copy of the payload.
   * Errors in handlers are logged.
   *
   * @param {PluginEntry} plugin
   * @param {string} name
   * @param {(payload: Object) => any} handler
   * @returns {() => void} unsubscribe
   */
  subscribe(plugin, name, handler) {
    if (!ServerEvents.isKnownEvent(name)) {
      throw new Error(`Unknown server event "${name}". Events: ${ServerEvents.eventNames.join(', ')}`)
    }
    if (typeof handler !== 'function') throw new Error('Event handler must be a function')
    if (plugin.status !== 'starting' && plugin.status !== 'running') {
      throw new Error('A plugin can only subscribe to events while it is running')
    }

    const runId = plugin.runId
    const unsubscribeEvent = ServerEvents.on(name, (payload) => {
      setImmediate(() => {
        if (plugin.runId !== runId || plugin.status !== 'running') return
        Promise.resolve()
          .then(() => handler(structuredClone(payload)))
          .catch((error) => Logger.error(`[PluginManager] Plugin "${plugin.manifest.name}" handler for "${name}" failed`, error))
      })
    })
    const unsubscribe = () => {
      unsubscribeEvent()
      plugin.subscriptions = plugin.subscriptions.filter((fn) => fn !== unsubscribe)
    }
    plugin.subscriptions.push(unsubscribe)
    return unsubscribe
  }

  /**
   * Context passed to every plugin hook.
   * Plugins with "apiVersion": 1 get the stable plugin API, others get server internals.
   *
   * @param {PluginEntry} plugin
   * @param {Object} [extra] Hook specific properties
   * @returns {PluginContext}
   */
  getContext(plugin, extra = {}) {
    if (plugin.manifest.apiVersion >= 1) {
      return createPluginApiV1(this, plugin, extra)
    }
    return {
      Logger,
      Database,
      SocketAuthority,
      TaskManager,
      ShareManager,
      RssFeedManager,
      PodcastManager: this.podcastManager,
      pluginInstance: plugin.instance,
      manifest: plugin.manifest,
      pluginPath: plugin.path,
      ...extra
    }
  }
}

module.exports = PluginManagerProcess
