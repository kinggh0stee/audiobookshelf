/**
 * Example audiobookshelf plugin, written for plugin API version 1. See ../README.md for the plugin API.
 *
 * Install by copying this folder to {metadata}/plugins/example-plugin, starting the server
 * with ALLOW_PLUGINS=1, and approving the plugin on the Plugins page as the root user.
 */

const MAX_REPORTS = 500

/**
 * POST json to the configured webhook. Errors are logged, never thrown.
 *
 * @param {Object} context plugin API
 * @param {Object} body
 * @returns {Promise<boolean>} true if sent
 */
async function sendWebhook(context, body) {
  const { webhookUrl, webhookToken } = context.getConfig()
  if (!webhookUrl) return false
  const headers = { 'Content-Type': 'application/json' }
  if (webhookToken) headers.Authorization = `Bearer ${webhookToken}`
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    })
    if (!response.ok) throw new Error(`Webhook responded with status ${response.status}`)
    return true
  } catch (error) {
    context.log.error(`Failed to send webhook: ${error.message}`)
    return false
  }
}

/**
 * Called when the plugin starts: when the server starts, and when the plugin is enabled, reloaded or updated
 *
 * @param {Object} context plugin API
 */
module.exports.init = async (context) => {
  // Server events arrive after the change is saved, so a slow webhook never delays the server.
  // Errors thrown by handlers, also async ones, are logged.
  context.events.on('mediaProgress.finished', async ({ mediaProgress }) => {
    if (!context.getConfig().notifyOnFinished) return

    const user = await context.users.get(mediaProgress.userId)
    const libraryItem = mediaProgress.libraryItemId ? await context.libraryItems.get(mediaProgress.libraryItemId) : null
    await sendWebhook(context, {
      event: 'finished',
      userId: mediaProgress.userId,
      username: user?.username || null,
      libraryItemId: mediaProgress.libraryItemId,
      episodeId: mediaProgress.episodeId,
      title: libraryItem?.media?.metadata?.title || null
    })
  })

  context.log.info('Started')
}

/**
 * Called when the plugin stops: when it is disabled, reloaded, updated or uninstalled, and when the server stops.
 * Event handlers are removed for you. Stop your own timers and close connections here.
 *
 * @param {Object} context plugin API
 */
module.exports.shutdown = async (context) => {
  context.log.info('Stopped')
}

/**
 * Called when a user clicks one of the plugin's extensions
 *
 * @param {Object} context plugin API, with `user` and, for item targets, `libraryItem`
 * @param {string} actionName extension name from manifest.json
 * @param {string} target extension target
 * @param {Object} data values from the extension prompt
 * @returns {Promise<{ message?: string, error?: string }>}
 */
module.exports.onAction = async (context, actionName, target, data) => {
  const { user, libraryItem } = context

  if (actionName === 'reportItem') {
    const report = {
      libraryItemId: libraryItem.id,
      title: libraryItem.media.metadata.title,
      userId: user.id,
      username: user.username,
      issue: data.issue,
      details: data.details,
      createdAt: Date.now()
    }
    context.log.info(`"${user.username}" reported "${report.issue}" for "${report.title}": ${report.details || '(no details)'}`)

    // Plugin storage is kept in the database with the plugin's settings.
    // "update" and not "set", so two reports at the same time are both kept
    await context.storage.update('reports', (reports = []) => [...reports, report].slice(-MAX_REPORTS))

    await sendWebhook(context, { event: 'report', ...report })
    return { message: 'Thanks, your report was sent' }
  }

  if (actionName === 'showReportCount') {
    const reports = context.storage.get('reports') || []
    const itemReports = reports.filter((r) => r.libraryItemId === libraryItem.id)
    if (!itemReports.length) return { message: 'No issues have been reported for this item' }
    const latest = itemReports[itemReports.length - 1]
    return { message: `${itemReports.length} report(s). Latest from ${latest.username}: ${latest.issue}` }
  }

  return { error: `Unknown action "${actionName}"` }
}

/**
 * Called when an admin saves the plugin settings while the plugin is running. Return { error } to reject them.
 *
 * @param {Object} context plugin API
 * @param {Object} config validated settings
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
  context.log.info('Settings saved')
}
