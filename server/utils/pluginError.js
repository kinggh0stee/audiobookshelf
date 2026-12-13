/**
 * An error with an HTTP status, for plugin errors the API returns to the client
 */
class PluginError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   */
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

module.exports = { PluginError }
