/**
 * Example audiobookshelf plugin. See ../README.md for the plugin API.
 *
 * Install by copying this folder to {metadata}/plugins/example-plugin
 * and starting the server with ALLOW_PLUGINS=1.
 */

const MAX_REPORTS = 500

/**
 * POST json to the configured webhook. Errors are logged, never thrown,
 * because this also runs from a database hook where an unhandled
 * rejection would stop the server.
 *
 * @param {Object} context plugin context
 * @param {Object} body
 * @returns {Promise<boolean>} true if sent
 */
async function sendWebhook(context, body) {
  const webhookUrl = context.pluginInstance.config?.webhookUrl
  if (!webhookUrl) return false
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    })
    if (!response.ok) throw new Error(`Webhook responded with status ${response.status}`)
    return true
  } catch (error) {
    context.Logger.error(`[ExamplePlugin] Failed to send webhook: ${error.message}`)
    return false
  }
}

/**
 * Called once when the server starts
 *
 * @param {Object} context
 */
module.exports.init = async (context) => {
  const { Database, Logger } = context

  // React to server events with Sequelize model hooks
  Database.mediaProgressModel.addHook('afterSave', 'examplePluginFinished', (mediaProgress) => {
    if (!mediaProgress.isFinished || !mediaProgress.changed('isFinished')) return
    if (!context.pluginInstance.config?.notifyOnFinished) return

    // Do not return the promise, so a slow webhook never delays saving progress
    sendWebhook(context, {
      event: 'finished',
      userId: mediaProgress.userId,
      mediaItemId: mediaProgress.mediaItemId,
      mediaItemType: mediaProgress.mediaItemType
    })
  })

  Logger.info('[ExamplePlugin] Initialized')
}

/**
 * Called when a user clicks one of the plugin's extensions
 *
 * @param {Object} context includes `user` and, for item targets, `libraryItem`
 * @param {string} actionName extension name from manifest.json
 * @param {string} target extension target
 * @param {Object} data values from the extension prompt
 * @returns {Promise<{ message?: string, error?: string }>}
 */
module.exports.onAction = async (context, actionName, target, data) => {
  const { Logger, pluginInstance, user, libraryItem } = context
  const reports = pluginInstance.extraData?.reports || []

  if (actionName === 'reportItem') {
    const report = {
      libraryItemId: libraryItem.id,
      title: libraryItem.media.title,
      userId: user.id,
      username: user.username,
      issue: data.issue,
      details: data.details,
      createdAt: Date.now()
    }
    Logger.info(`[ExamplePlugin] "${user.username}" reported "${report.issue}" for "${report.title}": ${report.details || '(no details)'}`)

    // extraData is the plugin's own storage on its db record
    pluginInstance.extraData = { ...pluginInstance.extraData, reports: [...reports, report].slice(-MAX_REPORTS) }
    await pluginInstance.save()

    await sendWebhook(context, { event: 'report', ...report })
    return { message: 'Thanks, your report was sent' }
  }

  if (actionName === 'showReportCount') {
    const itemReports = reports.filter((r) => r.libraryItemId === libraryItem.id)
    if (!itemReports.length) return { message: 'No issues have been reported for this item' }
    const latest = itemReports[itemReports.length - 1]
    return { message: `${itemReports.length} report(s). Latest from ${latest.username}: ${latest.issue}` }
  }

  return { error: `Unknown action "${actionName}"` }
}

/**
 * Called when an admin saves the plugin config. Return { error } to reject it.
 *
 * @param {Object} context
 * @param {Object} config validated config values
 */
module.exports.onConfigSave = async (context, config) => {
  if (config.webhookUrl) {
    let url = null
    try {
      url = new URL(config.webhookUrl)
    } catch {}
    if (!url || !['http:', 'https:'].includes(url.protocol)) {
      return { error: 'Webhook URL must be an http(s) URL' }
    }
  }
  context.Logger.info('[ExamplePlugin] Config updated')
}
