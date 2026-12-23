// @ts-check
/**
 * Example plugin: posts to a Discord channel with a Discord webhook.
 *
 * - New books, podcasts and podcast episodes are collected for a few seconds and posted together,
 *   so a library scan that adds many items does not flood the channel.
 * - Users who allow it on their account page ("userConfig") are announced when they finish a book or an episode.
 * - Admins can share an item from its menu, with a comment.
 *
 * Its tests, in the test folder, use the test kit in ../sdk. Run them with `node --test` in this folder.
 *
 * @typedef {import('../sdk/audiobookshelf-plugin').PluginHooks<Config, UserConfig>} Hooks
 * @typedef {import('../sdk/audiobookshelf-plugin').PluginContext<Config, UserConfig>} PluginContext
 * @typedef {import('../sdk/audiobookshelf-plugin').LibraryItem} LibraryItem
 * @typedef {import('../sdk/audiobookshelf-plugin').PodcastEpisode} PodcastEpisode
 *
 * @typedef Config settings from "config" in manifest.json
 * @property {string} webhookUrl
 * @property {string} serverUrl
 * @property {boolean} notifyNewItems
 * @property {boolean} notifyEpisodes
 * @property {boolean} notifyFinished
 * @property {string[]} libraries
 *
 * @typedef UserConfig settings each user sets for themselves, from "userConfig" in manifest.json
 * @property {boolean} shareFinished
 *
 * @typedef Embed a Discord embed, see https://discord.com/developers/docs/resources/message#embed-object
 * @property {string} title
 * @property {string} [description]
 * @property {string} [url]
 * @property {number} [color]
 */

/** How long new items are collected before they are posted */
const BATCH_DELAY_MS = 10 * 1000
/** Discord accepts at most 10 embeds in a message */
const MAX_EMBEDS_PER_MESSAGE = 10
/** Items in one batch after which the rest are only counted */
const MAX_EMBEDS_PER_BATCH = 30
const REQUEST_TIMEOUT_MS = 15 * 1000
const COLOR = 0x1ad691

/** @type {Embed[]} embeds waiting to be posted */
let pendingEmbeds = []
let pendingOverflow = 0
/** @type {ReturnType<typeof setTimeout>|null} */
let flushTimer = null
/** @type {PluginContext|null} the context of init, for the timer */
let initContext = null

/**
 * @param {string|null|undefined} text
 * @param {number} maxLength
 * @returns {string}
 */
function clip(text, maxLength) {
  const value = String(text || '')
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value
}

/**
 * Titles and names come from file tags and podcast feeds. Without this, someone who can add a book or runs a feed
 * could write "[Log in again](https://…)" in one, and Discord would show it as a link from this server.
 *
 * @param {string} text
 * @returns {string} the text with Discord's formatting characters escaped
 */
function escapeMarkdown(text) {
  return text.replace(/[\\*_~`|<>[\]()]/g, '\\$&')
}

/**
 * @param {Config} config
 * @param {string} libraryItemId
 * @returns {string|undefined} a link to the item page, if the server address is set
 */
function itemUrl(config, libraryItemId) {
  if (!config.serverUrl) return undefined
  return `${config.serverUrl.replace(/\/+$/, '')}/item/${encodeURIComponent(libraryItemId)}`
}

/**
 * @param {Config} config
 * @param {string} libraryId
 * @returns {boolean} the plugin posts about items in the library
 */
function isLibraryIncluded(config, libraryId) {
  return !config.libraries?.length || config.libraries.includes(libraryId)
}

/**
 * A Discord embed for a library item: title, authors, narrators and series
 *
 * @param {Config} config
 * @param {LibraryItem} libraryItem
 * @param {string} [heading] shown above the details
 * @returns {Embed}
 */
function itemEmbed(config, libraryItem, heading) {
  const lines = heading ? [heading] : []
  if (libraryItem.mediaType === 'book') {
    const { metadata } = libraryItem.media
    if (metadata.authors.length) lines.push(`by ${escapeMarkdown(metadata.authors.map((author) => author.name).join(', '))}`)
    if (metadata.narrators.length) lines.push(`Narrated by ${escapeMarkdown(metadata.narrators.join(', '))}`)
    for (const series of metadata.series) lines.push(escapeMarkdown(series.sequence ? `${series.name} #${series.sequence}` : series.name))
  } else if (libraryItem.media.metadata.author) {
    lines.push(`by ${escapeMarkdown(libraryItem.media.metadata.author)}`)
  }
  return {
    title: clip(escapeMarkdown(libraryItem.media.metadata.title || 'Untitled'), 256),
    description: clip(lines.join('\n'), 2000),
    url: itemUrl(config, libraryItem.id),
    color: COLOR
  }
}

/**
 * Post a message to the webhook. Discord answers 429 when the channel gets too many messages:
 * then wait as long as it asks, once.
 *
 * @param {PluginContext} context
 * @param {{ content?: string, embeds?: Embed[] }} message
 * @param {AbortSignal} [signal] context.signal in hooks
 */
async function postMessage(context, message, signal) {
  const { webhookUrl } = context.getConfig()
  if (!webhookUrl) throw new Error('Set the Discord webhook URL in the plugin settings')
  // Text from items, like titles, must never ping anyone
  const body = JSON.stringify({ username: 'Audiobookshelf', allowed_mentions: { parse: [] }, ...message })
  for (let attempt = 1; ; attempt++) {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    })
    if (response.status === 429 && attempt === 1) {
      // Seconds to wait
      const retryAfter = Number((await response.json().catch(() => ({}))).retry_after)
      await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(Number.isFinite(retryAfter) ? retryAfter : 1, 0), 10) * 1000))
      continue
    }
    if (!response.ok) throw new Error(`Discord answered with status ${response.status}`)
    return
  }
}

/**
 * Post the embeds waiting in the batch, at most 10 in a message
 *
 * @param {PluginContext} context
 */
async function flush(context) {
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = null
  const embeds = pendingEmbeds
  const overflow = pendingOverflow
  pendingEmbeds = []
  pendingOverflow = 0
  try {
    for (let index = 0; index < embeds.length; index += MAX_EMBEDS_PER_MESSAGE) {
      const isLast = index + MAX_EMBEDS_PER_MESSAGE >= embeds.length
      await postMessage(context, {
        content: index === 0 ? `New on Audiobookshelf (${embeds.length + overflow}):` : undefined,
        embeds: embeds.slice(index, index + MAX_EMBEDS_PER_MESSAGE)
      })
      if (isLast && overflow) await postMessage(context, { content: `…and ${overflow} more.` })
    }
  } catch (error) {
    context.log.error(`Could not post ${embeds.length + overflow} new item(s) to Discord: ${error.message}`)
  }
}

/**
 * Add an embed to the batch, and post the batch soon
 *
 * @param {PluginContext} context
 * @param {Embed} embed
 */
function addToBatch(context, embed) {
  if (pendingEmbeds.length >= MAX_EMBEDS_PER_BATCH) pendingOverflow++
  else pendingEmbeds.push(embed)
  if (!flushTimer) flushTimer = setTimeout(() => flush(context), BATCH_DELAY_MS)
}

/**
 * @param {PluginContext} context
 * @param {{ libraryItem: LibraryItem }} payload
 */
function onItemAdded(context, { libraryItem }) {
  const config = context.getConfig()
  if (!config.notifyNewItems || !isLibraryIncluded(config, libraryItem.libraryId)) return
  addToBatch(context, itemEmbed(config, libraryItem, libraryItem.mediaType === 'book' ? 'New book' : 'New podcast'))
}

/**
 * @param {PluginContext} context
 * @param {{ podcastEpisode: PodcastEpisode & { libraryItem: LibraryItem } }} payload
 */
function onEpisodeDownloaded(context, { podcastEpisode }) {
  const config = context.getConfig()
  const { libraryItem } = podcastEpisode
  if (!config.notifyEpisodes || !isLibraryIncluded(config, libraryItem.libraryId)) return
  addToBatch(context, {
    title: clip(escapeMarkdown(podcastEpisode.title || 'New episode'), 256),
    description: clip(`New episode of ${escapeMarkdown(libraryItem.media.metadata.title || 'a podcast')}`, 2000),
    url: itemUrl(config, libraryItem.id),
    color: COLOR
  })
}

/**
 * Announce that a user finished a book or an episode, if they allow it
 *
 * @param {PluginContext} context
 * @param {{ mediaProgress: import('../sdk/audiobookshelf-plugin').MediaProgress }} payload
 */
async function onFinished(context, { mediaProgress }) {
  const config = context.getConfig()
  if (!config.notifyFinished || !mediaProgress.libraryItemId) return
  // Users who saved their settings, with the settings. Users who never did have not allowed it.
  const entry = (await context.users.listWithConfig()).find(({ user }) => user.id === mediaProgress.userId)
  if (!entry?.config.shareFinished) return

  const libraryItem = await context.libraryItems.get(mediaProgress.libraryItemId)
  if (!libraryItem || !isLibraryIncluded(config, libraryItem.libraryId)) return
  const username = escapeMarkdown(entry.user.username)
  let embed = itemEmbed(config, libraryItem, `${username} finished this book`)
  if (libraryItem.mediaType === 'podcast') {
    const episode = libraryItem.media.episodes.find((e) => e.id === mediaProgress.episodeId)
    embed = { ...itemEmbed(config, libraryItem), title: clip(escapeMarkdown(episode?.title || 'An episode'), 256), description: `${username} finished an episode of ${escapeMarkdown(clip(libraryItem.media.metadata.title || 'a podcast', 200))}` }
  }
  try {
    await postMessage(context, { embeds: [embed] })
  } catch (error) {
    context.log.error(`Could not post to Discord: ${error.message}`)
  }
}

/** @type {Hooks['init']} */
module.exports.init = async (context) => {
  initContext = context
  context.events.on('libraryItem.added', (payload) => onItemAdded(context, payload))
  context.events.on('podcastEpisode.downloaded', (payload) => onEpisodeDownloaded(context, payload))
  context.events.on('mediaProgress.finished', (payload) => onFinished(context, payload))
}

/**
 * Post what is waiting before the plugin stops, so a reload or an update loses nothing
 *
 * @type {Hooks['shutdown']}
 */
module.exports.shutdown = async () => {
  if (initContext && (pendingEmbeds.length || pendingOverflow)) await flush(initContext)
  if (flushTimer) clearTimeout(flushTimer)
  flushTimer = null
  initContext = null
}

/**
 * "Share on Discord" in the menu of an item, for admins
 *
 * @type {Hooks['onAction']}
 */
module.exports.onAction = async (context, actionName, target, data) => {
  if (actionName !== 'share' || !context.libraryItem) return { error: `Unknown action "${actionName}"` }
  const config = context.getConfig()
  const comment = typeof data.comment === 'string' ? data.comment.trim() : ''
  const username = escapeMarkdown(context.user.username)
  try {
    await postMessage(context, { content: clip(comment ? `${username}: ${comment}` : `${username} shared:`, 2000), embeds: [itemEmbed(config, context.libraryItem)] }, context.signal)
  } catch (error) {
    return { error: `Could not post to Discord: ${error.message}` }
  }
  return { message: 'Posted to Discord' }
}
