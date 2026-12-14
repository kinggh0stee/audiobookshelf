const util = require('util')

/** Lines kept for each plugin */
const DEFAULT_MAX_ENTRIES = 500
/** Longer messages are cut. The server log keeps them whole. */
const MAX_MESSAGE_LENGTH = 4000
const LEVELS = ['debug', 'info', 'warn', 'error']

/**
 * @typedef {'debug'|'info'|'warn'|'error'} PluginLogLevel
 *
 * @typedef PluginLogEntry
 * @property {number} id increases with each line
 * @property {string} timestamp ISO 8601
 * @property {PluginLogLevel} level
 * @property {'plugin'|'server'} source plugin: written by the plugin, with context.log or by printing in its process. server: written by the server about the plugin.
 * @property {string} message
 */

/**
 * @param {any[]} args
 * @returns {string} the arguments joined as the server log joins them
 */
function formatLogArgs(args) {
  return args.map((arg) => (typeof arg === 'string' ? arg : util.inspect(arg))).join(' ')
}

/**
 * The recent log lines of each plugin, kept in memory for plugin authors and admins
 */
class PluginLogs {
  /**
   * @param {Object} [options]
   * @param {number} [options.maxEntries] lines kept for each plugin
   */
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    this.maxEntries = maxEntries
    /** @type {Map<string, PluginLogEntry[]>} */
    this.entriesByPlugin = new Map()
    this.lastId = 0
    /** @type {Set<(pluginId: string, entry: PluginLogEntry) => void>} */
    this.listeners = new Set()
  }

  /**
   * @param {string} pluginId
   * @param {PluginLogLevel} level
   * @param {string} message
   * @param {'plugin'|'server'} source
   * @returns {PluginLogEntry|null}
   */
  add(pluginId, level, message, source) {
    if (typeof pluginId !== 'string' || !pluginId) return null
    const text = String(message)
    /** @type {PluginLogEntry} */
    const entry = {
      id: ++this.lastId,
      timestamp: new Date().toISOString(),
      level: LEVELS.includes(level) ? level : 'info',
      source: source === 'server' ? 'server' : 'plugin',
      message: text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text
    }
    let entries = this.entriesByPlugin.get(pluginId)
    if (!entries) {
      entries = []
      this.entriesByPlugin.set(pluginId, entries)
    }
    entries.push(entry)
    if (entries.length > this.maxEntries) entries.splice(0, entries.length - this.maxEntries)
    for (const listener of this.listeners) {
      try {
        listener(pluginId, entry)
      } catch {
        // A listener that fails does not stop logging
      }
    }
    return entry
  }

  /**
   * @param {string} pluginId
   * @param {Object} [options]
   * @param {number} [options.after] only lines with a higher id
   * @returns {PluginLogEntry[]} oldest first
   */
  get(pluginId, { after = 0 } = {}) {
    return (this.entriesByPlugin.get(pluginId) || []).filter((entry) => entry.id > after)
  }

  /**
   * @param {string} pluginId
   */
  clear(pluginId) {
    this.entriesByPlugin.delete(pluginId)
  }

  clearAll() {
    this.entriesByPlugin.clear()
  }

  /**
   * @param {(pluginId: string, entry: PluginLogEntry) => void} listener called for each new line
   * @returns {() => void} removes the listener
   */
  onEntry(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

module.exports = { PluginLogs, formatLogArgs, DEFAULT_MAX_ENTRIES, MAX_MESSAGE_LENGTH }
