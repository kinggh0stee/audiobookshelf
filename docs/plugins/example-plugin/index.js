/**
 * Example audiobookshelf plugin, written for plugin API version 1. See ../README.md for the plugin API.
 *
 * Install by copying this folder to {metadata}/plugins/example-plugin, starting the server
 * with ALLOW_PLUGINS=1, and approving the plugin on the Plugins page as the root user.
 */

const crypto = require('crypto')

const MAX_REPORTS = 500

/**
 * POST json to the configured webhook. Errors are logged, never thrown.
 *
 * @param {Object} context plugin API
 * @param {Object} body
 * @param {AbortSignal} [signal] context.signal in hooks: stops waiting when the hook times out or the plugin stops
 * @returns {Promise<boolean>} true if sent
 */
async function sendWebhook(context, body, signal) {
  const { webhookUrl, webhookToken } = context.getConfig()
  if (!webhookUrl) return false
  const headers = { 'Content-Type': 'application/json' }
  if (webhookToken) headers.Authorization = `Bearer ${webhookToken}`
  const timeout = AbortSignal.timeout(10000)
  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    if (!response.ok) throw new Error(`Webhook responded with status ${response.status}`)
    return true
  } catch (error) {
    context.log.error(`Failed to send webhook: ${error.message}`)
    return false
  }
}

/**
 * @param {Object} context plugin API
 * @returns {Object[]} all reports, oldest first
 */
function getReports(context) {
  return context.storage.get('reports') || []
}

/**
 * @param {PluginContext} context plugin API
 * @param {(report: any) => boolean} isRemoved
 * @returns {Promise<number>} how many reports were removed
 */
async function removeReports(context, isRemoved) {
  let removed = 0
  await context.storage.update('reports', (reports = []) => {
    const remaining = reports.filter((/** @type {any} */ report) => !isRemoved(report))
    removed = reports.length - remaining.length
    return remaining
  })
  return removed
}

/**
 * Shorten text for a table cell. A page is rejected when a cell is longer than 2000 characters.
 *
 * @param {string} text
 * @param {number} maxLength
 */
function clip(text, maxLength) {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

/**
 * Send the reports made since the last summary to the webhook
 *
 * @param {Object} context plugin API
 * @returns {Promise<{ message?: string, error?: string }>}
 */
async function sendSummary(context) {
  const since = context.storage.get('lastSummaryAt') || 0
  const newReports = getReports(context).filter((r) => r.createdAt > since)
  if (!newReports.length) return { message: 'No new reports' }

  const sent = await sendWebhook(context, { event: 'summary', since, reports: newReports }, context.signal)
  if (!sent) return { error: 'Could not send the summary to the webhook' }
  await context.storage.set('lastSummaryAt', Math.max(...newReports.map((r) => r.createdAt)))
  return { message: `Sent ${newReports.length} new report(s)` }
}

/**
 * Save a report from a user and send it to the webhook
 *
 * @param {Object} context plugin API of the onAction hook
 * @param {Object} report
 */
async function addReport(context, report) {
  const { user, userConfig } = context
  const fullReport = {
    id: crypto.randomUUID(),
    ...report,
    userId: user.id,
    // Settings each user can change on their account page ("userConfig" in manifest.json)
    username: userConfig.displayName || user.username,
    createdAt: Date.now()
  }
  context.log.info(`"${user.username}" reported "${fullReport.issue}" for "${fullReport.title}": ${fullReport.details || '(no details)'}`)

  // Plugin storage is kept in the database with the plugin's settings
  // "update" and not "set", so two reports at the same time are both kept
  await context.storage.update('reports', (reports = []) => [...reports, fullReport].slice(-MAX_REPORTS))
  await sendWebhook(context, { event: 'report', ...fullReport }, context.signal)
}

/**
 * Called when the plugin starts: when the server starts, and when the plugin is enabled, reloaded or updated
 *
 * @param {Object} context plugin API
 */
module.exports.init = async (context) => {
  // Reports saved by version 1.0.0 have no id, which the reports page needs to resolve them
  const reports = getReports(context)
  if (reports.some((r) => !r.id)) {
    await context.storage.set(
      'reports',
      reports.map((r) => (r.id ? r : { ...r, id: crypto.randomUUID() }))
    )
  }

  // Server events arrive after the change is saved, so a slow webhook never delays the server.
  // Errors thrown by handlers, also async ones, are logged.
  context.events.on('mediaProgress.finished', async ({ mediaProgress }) => {
    const config = context.getConfig()
    if (!config.notifyOnFinished) return

    const libraryItem = mediaProgress.libraryItemId ? await context.libraryItems.get(mediaProgress.libraryItemId) : null
    if (config.finishedLibraries?.length && !config.finishedLibraries.includes(libraryItem?.libraryId)) return

    // Each user decides on their account page whether the plugin tells the webhook
    const userConfig = await context.users.getConfig(mediaProgress.userId)
    if (!userConfig?.shareFinished) return

    const user = await context.users.get(mediaProgress.userId)
    await sendWebhook(context, {
      event: 'finished',
      userId: mediaProgress.userId,
      username: userConfig.displayName || user?.username || null,
      libraryItemId: mediaProgress.libraryItemId,
      episodeId: mediaProgress.episodeId,
      title: libraryItem?.media?.metadata?.title || null
    })
  })

  context.log.info('Started')
}

/**
 * Called when the plugin stops: when it is disabled, reloaded, updated or uninstalled, and when the server stops.
 * Event handlers and scheduled jobs are removed for you. Stop your own timers and close connections here.
 *
 * @param {Object} context plugin API
 */
module.exports.shutdown = async (context) => {
  context.log.info('Stopped')
}

/**
 * Called when a user clicks one of the plugin's extensions
 *
 * @param {Object} context plugin API, with `user`, `userConfig` and what the extension is used on, e.g. `libraryItem`
 * @param {string} actionName extension name from manifest.json
 * @param {string} target extension target
 * @param {Object} data values from the extension prompt
 * @returns {Promise<{ message?: string, error?: string }>}
 */
module.exports.onAction = async (context, actionName, target, data) => {
  const { libraryItem, episode, library } = context

  if (actionName === 'reportItem' || actionName === 'reportItemFromCard') {
    await addReport(context, {
      libraryItemId: libraryItem.id,
      libraryId: libraryItem.libraryId,
      title: libraryItem.media.metadata.title,
      issue: data.issue,
      details: data.details
    })
    return { message: 'Thanks, your report was sent' }
  }

  if (actionName === 'reportEpisode') {
    await addReport(context, {
      libraryItemId: libraryItem.id,
      libraryId: libraryItem.libraryId,
      episodeId: episode.id,
      title: `${libraryItem.media.metadata.title}: ${episode.title}`,
      issue: 'episode',
      details: data.details
    })
    return { message: 'Thanks, your report was sent' }
  }

  if (actionName === 'showReportCount') {
    const itemReports = getReports(context).filter((r) => r.libraryItemId === libraryItem.id)
    if (!itemReports.length) return { message: 'No issues have been reported for this item' }
    const latest = itemReports[itemReports.length - 1]
    return { message: `${itemReports.length} report(s). Latest from ${latest.username}: ${latest.issue}` }
  }

  if (actionName === 'libraryReports') {
    const libraryReports = getReports(context).filter((r) => r.libraryId === library.id)
    const itemCount = new Set(libraryReports.map((r) => r.libraryItemId)).size
    return { message: libraryReports.length ? `${libraryReports.length} report(s) for ${itemCount} item(s) in ${library.name}` : `No issues have been reported in ${library.name}` }
  }

  return { error: `Unknown action "${actionName}"` }
}

/**
 * Called when the item page shows a panel of the plugin ("item.detail.panel" extensions)
 *
 * @param {Object} context plugin API, with `user` and `libraryItem`
 * @param {string} extensionName
 * @returns {Promise<Object|null>} the panel, or null to show nothing
 */
module.exports.onPanel = async (context, extensionName) => {
  if (extensionName !== 'reportsPanel') return null
  const itemReports = getReports(context).filter((r) => r.libraryItemId === context.libraryItem.id)
  if (!itemReports.length) return null

  // Plain text only: the web client never shows plugin text as HTML
  return {
    text: `${itemReports.length} report(s). The newest are listed first.`,
    rows: itemReports
      .slice(-10)
      .reverse()
      .map((r) => ({ label: `${new Date(r.createdAt).toISOString().slice(0, 10)} ${r.username}`, value: `${r.issue}${r.details ? `: ${r.details}` : ''}` }))
  }
}

/**
 * Called on the schedule of a job in manifest.json, or when an admin clicks "Run now"
 *
 * @param {Object} context plugin API
 * @param {string} jobName
 * @returns {Promise<{ message?: string, error?: string }>} shown as the result of the last run
 */
module.exports.onJob = async (context, jobName) => {
  if (jobName !== 'reportSummary') return { error: `Unknown job "${jobName}"` }
  if (!context.getConfig().dailySummary) return { message: 'The daily summary is off' }
  return sendSummary(context)
}

/**
 * Called for requests to the plugin's API routes, /api/plugins/{id}/routes/...
 *
 * @param {Object} context plugin API, with `user` who sent the request
 * @param {Object} request { method, path, route, params, query, body, headers }
 * @returns {Promise<{ status?: number, body?: any }|undefined>} the response, sent as JSON
 */
module.exports.onRequest = async (context, request) => {
  if (request.method === 'GET' && request.route === '/reports') {
    const { libraryItemId } = request.query
    const reports = getReports(context).filter((r) => !libraryItemId || r.libraryItemId === libraryItemId)
    return { body: { reports } }
  }

  if (request.method === 'DELETE' && request.route === '/reports/:libraryItemId') {
    const removed = await removeReports(context, (r) => r.libraryItemId === request.params.libraryItemId)
    if (!removed) return { status: 404, body: { error: 'No reports for this item' } }
    return { body: { removed } }
  }

  return { status: 404, body: { error: 'Not found' } }
}

/**
 * Called when a user opens one of the plugin's pages ("pages" in manifest.json), and again before each action on it.
 * The web app shows the blocks as plain text, in the same style as its own pages.
 *
 * @param {Object} context plugin API, with `user` who opened the page
 * @param {string} pageName page name from manifest.json
 * @param {{ language: string|null }} request language of the web app, e.g. "de"
 * @returns {Promise<{ title?: string, blocks: Object[] }>}
 */
module.exports.onPage = async (context, pageName, request) => {
  if (pageName !== 'reports') return { blocks: [{ type: 'text', text: `Unknown page "${pageName}"`, style: 'error' }] }

  const reports = getReports(context)
  const weekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
  const { webhookUrl } = context.getConfig()

  const blocks = [
    {
      type: 'stats',
      items: [
        { label: 'Open reports', value: reports.length },
        { label: 'Items with reports', value: new Set(reports.map((r) => r.libraryItemId)).size },
        { label: 'Reported in the last 7 days', value: reports.filter((r) => r.createdAt > weekAgo).length }
      ]
    },
    {
      type: 'table',
      columns: [
        { key: 'date', label: 'Date' },
        { key: 'title', label: 'Item' },
        { key: 'issue', label: 'Issue' },
        { key: 'username', label: 'Reported by' },
        { key: 'details', label: 'Details' }
      ],
      // Each row needs an id when the table has row actions: the action gets it as data.rowId
      rows: reports
        .slice(-50)
        .reverse()
        .map((r) => ({ id: r.id, date: new Date(r.createdAt).toISOString().slice(0, 10), title: clip(r.title, 200), issue: r.issue, username: r.username, details: clip(r.details || '', 300) })),
      rowActions: [{ name: 'resolve', label: 'Resolve', style: 'success' }],
      emptyText: 'No open reports'
    },
    {
      type: 'buttons',
      buttons: [
        { name: 'sendSummary', label: 'Send summary now' },
        { name: 'resolveAll', label: 'Resolve all', style: 'error', confirm: 'Resolve all reports? They are removed from the list.' }
      ]
    },
    { type: 'heading', text: 'Webhook' }
  ]

  if (webhookUrl) {
    blocks.push(
      { type: 'text', text: `Reports are sent to ${webhookUrl}`, style: 'muted' },
      {
        type: 'form',
        name: 'testWebhook',
        submitLabel: 'Send test',
        formFields: [{ name: 'message', type: 'text', label: 'Test message', required: true, maxLength: 200, default: 'Test from Audiobookshelf' }]
      }
    )
  } else {
    blocks.push({ type: 'text', text: 'Set a webhook URL in the plugin settings to send reports to another service.', style: 'warning' })
  }

  return { title: request.language === 'de' ? 'Problemmeldungen' : 'Issue reports', blocks }
}

/**
 * Called when a user submits a form, clicks a button or clicks a row action on a plugin page.
 * The server first calls onPage for the user and checks that the action is on the page, and checks form values.
 * The web app shows the message or error, then loads the page again.
 *
 * @param {Object} context plugin API, with `user` who ran the action
 * @param {string} pageName
 * @param {string} actionName name of the form, button or row action
 * @param {Object} data form values, the button's data, or { rowId } for a row action
 * @returns {Promise<{ message?: string, error?: string }>}
 */
module.exports.onPageAction = async (context, pageName, actionName, data) => {
  if (actionName === 'resolve') {
    const reports = getReports(context)
    const remaining = reports.filter((r) => r.id !== data.rowId)
    if (remaining.length === reports.length) return { error: 'This report was already resolved' }
    await context.storage.set('reports', remaining)
    context.log.info(`"${context.user.username}" resolved a report`)
    return { message: 'Report resolved' }
  }

  if (actionName === 'resolveAll') {
    const count = getReports(context).length
    await context.storage.set('reports', [])
    context.log.info(`"${context.user.username}" resolved all ${count} report(s)`)
    return { message: `Resolved ${count} report(s)` }
  }

  if (actionName === 'sendSummary') return sendSummary(context)

  if (actionName === 'testWebhook') {
    const sent = await sendWebhook(context, { event: 'test', message: data.message, username: context.user.username }, context.signal)
    return sent ? { message: 'Test sent' } : { error: 'Could not send the test. See the server log.' }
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
      return { error: 'Webhook URL must be a valid http(s) URL' }
    }
  }
  context.log.info('Settings saved')
}
