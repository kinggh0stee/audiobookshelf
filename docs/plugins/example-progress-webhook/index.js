// @ts-check
/**
 * Example plugin: sends the listening progress of users who turn it on to a web service, for example
 * to keep another app in sync. An admin sets the address in the plugin settings, and each user decides
 * on their account page ("userConfig").
 *
 * - Progress is saved every few seconds while users listen, so updates are sent at most once per
 *   book or episode in the time set by an admin. Finished books and episodes are always sent.
 * - Updates that fail are kept in the plugin's storage and sent again by a scheduled job.
 * - Users see their last updates on the "Progress sync" page.
 *
 * Each update is a POST request with JSON:
 *
 *   {
 *     "id": "unique id of the update, the same when it is sent again",
 *     "event": "progress" or "finished",
 *     "sentAt": "2026-01-01T12:00:00.000Z",
 *     "user": { "id", "username", "externalId" },
 *     "item": { "id", "libraryId", "mediaType", "title", "authors", "isbn", "asin", "episode": { "id", "title" } or null },
 *     "progress": { "progress", "currentTime", "duration", "isFinished", "finishedAt", "lastUpdate" }
 *   }
 *
 * Its tests, in the test folder, use the test kit in ../sdk. Run them with `node --test` in this folder.
 *
 * @typedef {import('../sdk/audiobookshelf-plugin').PluginHooks<Config, UserConfig>} Hooks
 * @typedef {import('../sdk/audiobookshelf-plugin').PluginContext<Config, UserConfig>} PluginContext
 * @typedef {import('../sdk/audiobookshelf-plugin').LibraryItem} LibraryItem
 * @typedef {import('../sdk/audiobookshelf-plugin').MediaProgress} MediaProgress
 * @typedef {import('../sdk/audiobookshelf-plugin').PageBlock} PageBlock
 *
 * @typedef Config settings from "config" in manifest.json
 * @property {string} endpointUrl
 * @property {string} token
 * @property {number} minIntervalMinutes
 *
 * @typedef UserConfig settings each user sets for themselves, from "userConfig" in manifest.json
 * @property {boolean} syncProgress
 * @property {string} externalId
 *
 * @typedef HistoryEntry an update as the user sees it on their page
 * @property {string} sentAt
 * @property {string} event
 * @property {string} title
 * @property {number} progress from 0 to 1
 * @property {string|null} error why sending failed
 *
 * @typedef QueuedUpdate an update that could not be sent
 * @property {string} endpointUrl the address it was meant for
 * @property {{ id: string, user: { id: string } } & Object<string, any>} update
 */

const crypto = require('crypto')

/** Failed updates kept to send again */
const MAX_QUEUE = 500
/** Updates each user sees on their page */
const MAX_HISTORY = 20
const REQUEST_TIMEOUT_MS = 15 * 1000

/** @type {Map<string, number>} when progress of a user for a book or episode was last handled */
const lastHandled = new Map()
/** Old entries of lastHandled are removed when it has more than this */
const MAX_LAST_HANDLED = 1000

/**
 * The book or episode of a progress update
 *
 * @param {LibraryItem} libraryItem
 * @param {string|null} episodeId
 */
function itemDetails(libraryItem, episodeId) {
  const base = { id: libraryItem.id, libraryId: libraryItem.libraryId, mediaType: libraryItem.mediaType, title: libraryItem.media.metadata.title }
  if (libraryItem.mediaType === 'book') {
    const { metadata } = libraryItem.media
    return { ...base, authors: metadata.authors.map((author) => author.name), isbn: metadata.isbn, asin: metadata.asin, episode: null }
  }
  const episode = libraryItem.media.episodes.find((e) => e.id === episodeId)
  const author = libraryItem.media.metadata.author
  return { ...base, authors: author ? [author] : [], isbn: null, asin: null, episode: episode ? { id: episode.id, title: episode.title } : null }
}

/**
 * POST an update to the address in the settings
 *
 * @param {PluginContext} context
 * @param {Object} update
 * @param {AbortSignal} [signal] context.signal in hooks
 */
async function send(context, update, signal) {
  const { endpointUrl, token } = context.getConfig()
  if (!endpointUrl) throw new Error('Set the address to send updates to in the plugin settings')
  /** @type {Record<string, string>} */
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const response = await fetch(endpointUrl, { method: 'POST', headers, body: JSON.stringify(update), signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  if (!response.ok) throw new Error(`The service answered with status ${response.status}`)
}

/**
 * Keep an update in the user's storage, for their page
 *
 * @param {PluginContext} context
 * @param {string} userId
 * @param {HistoryEntry} entry
 */
async function addToHistory(context, userId, entry) {
  const storage = await context.users.storage(userId)
  await storage.update('history', (history = []) => [entry, ...history].slice(0, MAX_HISTORY))
}

/**
 * @param {PluginContext} context
 * @param {'progress'|'finished'} event
 * @param {MediaProgress} mediaProgress
 */
async function handleProgress(context, event, mediaProgress) {
  // Finishing sends "finished"; progress saved after that is for an item the user already finished
  if (event === 'progress' && mediaProgress.isFinished) return
  const key = `${mediaProgress.userId}:${mediaProgress.mediaItemId}`
  const now = Date.now()
  const { minIntervalMinutes, endpointUrl } = context.getConfig()
  const minIntervalMs = (minIntervalMinutes || 5) * 60 * 1000
  if (event === 'progress' && now - (lastHandled.get(key) || 0) < minIntervalMs) return
  lastHandled.set(key, now)
  if (lastHandled.size > MAX_LAST_HANDLED) {
    for (const [oldKey, time] of lastHandled) if (now - time >= minIntervalMs) lastHandled.delete(oldKey)
  }
  if (!mediaProgress.libraryItemId) return

  // Users who saved their settings, with the settings. Users who never did have not turned it on.
  const entry = (await context.users.listWithConfig()).find(({ user }) => user.id === mediaProgress.userId)
  if (!entry?.config.syncProgress) return
  const libraryItem = await context.libraryItems.get(mediaProgress.libraryItemId)
  if (!libraryItem) return

  const item = itemDetails(libraryItem, mediaProgress.episodeId)
  const update = {
    id: crypto.randomUUID(),
    event,
    sentAt: new Date(now).toISOString(),
    user: { id: entry.user.id, username: entry.user.username, externalId: entry.config.externalId || null },
    item,
    progress: {
      progress: mediaProgress.progress,
      currentTime: mediaProgress.currentTime,
      duration: mediaProgress.duration,
      isFinished: mediaProgress.isFinished,
      finishedAt: mediaProgress.finishedAt,
      lastUpdate: mediaProgress.lastUpdate
    }
  }
  /** @type {HistoryEntry} */
  const historyEntry = { sentAt: update.sentAt, event, title: item.episode?.title || item.title || 'Untitled', progress: mediaProgress.progress, error: null }
  try {
    await send(context, update)
  } catch (error) {
    context.log.warn(`Could not send progress of "${entry.user.username}": ${error.message}. It is sent again later.`)
    // Not get and then set: when the service is down, the updates of several users fail at the same time
    await context.storage.update('queue', (queue = []) => [...queue, { endpointUrl, update }].slice(-MAX_QUEUE))
    historyEntry.error = error.message
  }
  await addToHistory(context, entry.user.id, historyEntry)
}

/** @type {Hooks['init']} */
module.exports.init = async (context) => {
  context.events.on('mediaProgress.updated', ({ mediaProgress }) => handleProgress(context, 'progress', mediaProgress))
  context.events.on('mediaProgress.finished', ({ mediaProgress }) => handleProgress(context, 'finished', mediaProgress))
}

/**
 * Send the updates that failed again, oldest first. Updates of users who turned syncing off since, and updates
 * for another address than the one in the settings now, are not sent any more.
 *
 * @type {Hooks['onJob']}
 */
module.exports.onJob = async (context, jobName) => {
  if (jobName !== 'retry') return { error: `Unknown job "${jobName}"` }
  /** @type {QueuedUpdate[]} */
  const queue = context.storage.get('queue') || []
  if (!queue.length) return { message: 'Nothing to send' }

  let sent = 0
  const doneIds = new Set()
  for (const { endpointUrl, update } of queue) {
    if (context.signal.aborted) break
    const userConfig = await context.users.getConfig(update.user.id)
    if (userConfig?.syncProgress && endpointUrl === context.getConfig().endpointUrl) {
      try {
        await send(context, update, context.signal)
        sent++
      } catch (error) {
        context.log.warn(`Could not send an update again: ${error.message}`)
        break
      }
    }
    doneIds.add(update.id)
  }
  // Updates that failed while the job ran were added to the queue: keep them
  await context.storage.update('queue', (/** @type {QueuedUpdate[]} */ latest = []) => latest.filter(({ update }) => !doneIds.has(update.id)))
  const dropped = doneIds.size - sent
  const result = `Sent ${sent} of ${queue.length} update(s)${dropped ? `, removed ${dropped} that should not be sent any more` : ''}`
  return doneIds.size === queue.length ? { message: result } : { error: `${result}. The rest are sent next time.` }
}

/**
 * Users cannot turn it on before an admin set where to send updates
 *
 * @type {Hooks['onUserConfigSave']}
 */
module.exports.onUserConfigSave = async (context, values) => {
  if (values.syncProgress && !context.getConfig().endpointUrl) return { error: 'Your admin has not set up where to send progress yet' }
  return { message: values.syncProgress ? 'Your progress will be sent' : 'Your progress will not be sent' }
}

/**
 * The "Progress sync" page: whether the user's progress is sent, and their last updates
 *
 * @type {Hooks['onPage']}
 */
module.exports.onPage = async (context, pageName) => {
  if (pageName !== 'status') return { blocks: [{ type: 'text', text: `Unknown page "${pageName}"`, style: 'error' }] }
  const { endpointUrl } = context.getConfig()
  /** @type {HistoryEntry[]} */
  const history = context.userStorage.get('history') || []

  /** @type {PageBlock[]} */
  const blocks = []
  if (!context.userConfig.syncProgress) {
    blocks.push({ type: 'text', text: 'Your listening progress is not sent. Turn it on in your account settings, under the settings of this plugin.', style: 'muted' })
  } else if (!endpointUrl) {
    blocks.push({ type: 'text', text: 'Your admin has not set up where to send progress yet.', style: 'warning' })
  } else {
    blocks.push({ type: 'text', text: `Your listening progress is sent to ${new URL(endpointUrl).host}.`, style: 'success' })
  }
  blocks.push(
    { type: 'heading', text: 'Last updates' },
    {
      type: 'table',
      columns: [
        { key: 'sentAt', label: 'When' },
        { key: 'title', label: 'Book or episode' },
        { key: 'event', label: 'Update' },
        { key: 'progress', label: 'Progress' },
        { key: 'result', label: 'Result' }
      ],
      rows: history.map((entry) => ({
        sentAt: entry.sentAt.replace('T', ' ').slice(0, 16),
        title: entry.title.slice(0, 500),
        event: entry.event === 'finished' ? 'Finished' : 'Progress',
        progress: `${Math.round(entry.progress * 100)}%`,
        result: entry.error ? `Failed, sent again later: ${entry.error.slice(0, 500)}` : 'Sent'
      })),
      emptyText: 'No updates yet'
    }
  )
  if (history.length) blocks.push({ type: 'buttons', buttons: [{ name: 'clearHistory', label: 'Clear this list', style: 'error' }] })
  return { title: 'Progress sync', blocks }
}

/** @type {Hooks['onPageAction']} */
module.exports.onPageAction = async (context, pageName, actionName) => {
  if (actionName !== 'clearHistory') return { error: `Unknown action "${actionName}"` }
  await context.userStorage.set('history', [])
  return { message: 'List cleared' }
}
