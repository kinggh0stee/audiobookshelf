const Path = require('path')
const fs = require('../../libs/fsExtra')

/** Hooks a plugin can export, other than init */
const OPTIONAL_HOOKS = ['shutdown', 'onAction', 'onConfigSave', 'onPanel', 'onJob', 'onRequest', 'onMetadataSearch', 'onUserConfigSave', 'onPage', 'onPageAction']
const HOOK_NAMES = ['init', ...OPTIONAL_HOOKS]
const CRASH_WINDOW_MS = 10 * 60 * 1000
/** Folder in the plugins folder with a data folder for each plugin */
const DATA_FOLDER_NAME = '.data'
/** Prefix of the ids of plugin metadata providers: plugin-{pluginId}-{providerName} */
const METADATA_PROVIDER_PREFIX = 'plugin-'
/**
 * @param {import('../../models/Plugin').PluginSource|null} source
 * @returns {string} where a plugin was installed from, for log lines: ' from "..."', or '' when unknown
 */
function describeSource(source) {
  if (source?.type === 'repository') return ` from "${source.repositoryName}"`
  if (source?.type === 'url') return ` from "${source.url}"`
  if (source?.type === 'file') return ` from the file "${source.filename}"`
  return ''
}

/** Prefix of temporary folders in the plugins folder. Folders starting with "." are not loaded as plugins. */
const INSTALL_TEMP_PREFIX = '.install-'
const BACKUP_TEMP_PREFIX = '.backup-'
const DOWNLOAD_TEMP_PREFIX = '.download-'

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

/**
 * @param {string} path
 * @returns {Promise<string>} the real path, or the resolved path when it does not exist
 */
const realpathOrResolve = (path) => fs.realpath(path).catch(() => Path.resolve(path))

class TimeoutError extends Error {}
class PluginStoppedError extends Error {}

/**
 * @param {number} ms
 * @returns {string} e.g. "30 seconds" or "60 minutes"
 */
function formatDuration(ms) {
  return ms >= 120000 ? `${Math.round(ms / 60000)} minutes` : `${ms / 1000} seconds`
}

/**
 * Reject with a TimeoutError if `promise` has not settled after `ms`
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} message
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, message) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

module.exports = {
  OPTIONAL_HOOKS,
  HOOK_NAMES,
  CRASH_WINDOW_MS,
  DATA_FOLDER_NAME,
  METADATA_PROVIDER_PREFIX,
  describeSource,
  INSTALL_TEMP_PREFIX,
  BACKUP_TEMP_PREFIX,
  DOWNLOAD_TEMP_PREFIX,
  isPlainObject,
  realpathOrResolve,
  TimeoutError,
  PluginStoppedError,
  formatDuration,
  withTimeout
}
