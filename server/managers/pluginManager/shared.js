/** Prefix of the ids of plugin metadata providers: plugin-{pluginId}-{providerName} */
const METADATA_PROVIDER_PREFIX = 'plugin-'

/** Prefix of temporary folders in the plugins folder. Folders starting with "." are not loaded as plugins. */
const INSTALL_TEMP_PREFIX = '.install-'
const BACKUP_TEMP_PREFIX = '.backup-'
const DOWNLOAD_TEMP_PREFIX = '.download-'

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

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
  METADATA_PROVIDER_PREFIX,
  INSTALL_TEMP_PREFIX,
  BACKUP_TEMP_PREFIX,
  DOWNLOAD_TEMP_PREFIX,
  isPlainObject,
  TimeoutError,
  PluginStoppedError,
  formatDuration,
  withTimeout
}
