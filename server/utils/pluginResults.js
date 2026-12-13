const CustomProviderAdapter = require('../providers/CustomProviderAdapter')

/**
 * Checks for what plugin hooks return: item page panels, API route responses and metadata matches.
 * A plugin is trusted code, so these checks are there to give plugin authors clear errors
 * and to keep the client safe from values it cannot show, not to stop a hostile plugin.
 */

const PANEL_TITLE_MAX_LENGTH = 200
const PANEL_TEXT_MAX_LENGTH = 10000
const PANEL_LABEL_MAX_LENGTH = 200
const PANEL_VALUE_MAX_LENGTH = 2000
const PANEL_MAX_ROWS = 100
const PANEL_MAX_LINKS = 20
const MAX_METADATA_MATCHES = 50

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && !!value.trim()

/**
 * @param {*} value
 * @returns {boolean}
 */
function isHttpUrl(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * @typedef PluginPanel Content of an item page panel. The client shows it as plain text.
 * @property {string|null} title
 * @property {string|null} text
 * @property {{ label: string, value: string }[]} rows
 * @property {{ label: string, url: string }[]} links
 */

/**
 * Check the value an onPanel hook returned
 *
 * @param {*} value
 * @returns {{ panel: PluginPanel|null, error?: string }} panel is null when the plugin has nothing to show
 */
function normalizePanel(value) {
  if (value === undefined || value === null) return { panel: null }
  if (!isPlainObject(value)) return { panel: null, error: 'onPanel must return an object, or null for no panel' }

  const optionalText = (key, maxLength) => {
    const text = value[key]
    if (text === undefined || text === null || text === '') return { value: null }
    if (typeof text !== 'string') return { error: `"${key}" must be a string` }
    if (text.length > maxLength) return { error: `"${key}" can be at most ${maxLength} characters` }
    return { value: text }
  }
  const title = optionalText('title', PANEL_TITLE_MAX_LENGTH)
  if (title.error) return { panel: null, error: title.error }
  const text = optionalText('text', PANEL_TEXT_MAX_LENGTH)
  if (text.error) return { panel: null, error: text.error }

  const rows = []
  if (value.rows !== undefined && value.rows !== null) {
    if (!Array.isArray(value.rows) || value.rows.length > PANEL_MAX_ROWS) return { panel: null, error: `"rows" must be an array of at most ${PANEL_MAX_ROWS} rows` }
    for (const [index, row] of value.rows.entries()) {
      const rowValue = isPlainObject(row) ? row.value : undefined
      if (!isPlainObject(row) || !isNonEmptyString(row.label) || row.label.length > PANEL_LABEL_MAX_LENGTH || !(rowValue === null || ['string', 'number', 'boolean'].includes(typeof rowValue))) {
        return { panel: null, error: `"rows[${index}]" must be { label, value } with a label of at most ${PANEL_LABEL_MAX_LENGTH} characters and a string, number, boolean or null value` }
      }
      const valueText = rowValue === null ? '' : String(rowValue)
      if (valueText.length > PANEL_VALUE_MAX_LENGTH) return { panel: null, error: `"rows[${index}].value" can be at most ${PANEL_VALUE_MAX_LENGTH} characters` }
      rows.push({ label: row.label, value: valueText })
    }
  }

  const links = []
  if (value.links !== undefined && value.links !== null) {
    if (!Array.isArray(value.links) || value.links.length > PANEL_MAX_LINKS) return { panel: null, error: `"links" must be an array of at most ${PANEL_MAX_LINKS} links` }
    for (const [index, link] of value.links.entries()) {
      if (!isPlainObject(link) || !isNonEmptyString(link.label) || link.label.length > PANEL_LABEL_MAX_LENGTH || !isHttpUrl(link.url)) {
        return { panel: null, error: `"links[${index}]" must be { label, url } with a label of at most ${PANEL_LABEL_MAX_LENGTH} characters and an http(s) url` }
      }
      links.push({ label: link.label, url: link.url })
    }
  }

  if (!title.value && !text.value && !rows.length && !links.length) return { panel: null }
  return { panel: { title: title.value, text: text.value, rows, links } }
}

/**
 * Check the value an onRequest hook returned: { status?, body? } or nothing for "204 No Content"
 *
 * @param {*} value
 * @returns {{ status?: number, json?: string|null, error?: string }} json is null for a response without a body
 */
function normalizeRouteResponse(value) {
  if (value === undefined || value === null) return { status: 204, json: null }
  if (!isPlainObject(value)) return { error: 'onRequest must return { status, body }, or nothing for 204 No Content' }
  const unknownKeys = Object.keys(value).filter((key) => key !== 'status' && key !== 'body')
  if (unknownKeys.length) return { error: `onRequest returned unknown keys ${unknownKeys.join(', ')}. Return { status, body }.` }

  const status = value.status ?? 200
  // Plugins cannot set headers, so a redirect (3xx) would have no Location to go to
  const isSuccess = Number.isInteger(status) && status >= 200 && status <= 299
  const isError = Number.isInteger(status) && status >= 400 && status <= 599
  if (!isSuccess && !isError) return { error: '"status" must be a whole number from 200 to 299 or from 400 to 599. Plugin routes cannot redirect.' }
  if (value.body === undefined || status === 204) return { status, json: null }

  let json
  try {
    json = JSON.stringify(value.body)
  } catch (error) {
    return { error: `"body" cannot be sent as JSON: ${error.message}` }
  }
  if (json === undefined) return { error: '"body" cannot be sent as JSON' }
  return { status, json }
}

/**
 * Check the value an onMetadataSearch hook returned: an array of book matches,
 * in the format of custom metadata providers
 *
 * @param {*} value
 * @returns {{ matches: Object[], error?: string }}
 */
function normalizeMetadataMatches(value) {
  if (value === undefined || value === null) return { matches: [] }
  if (!Array.isArray(value)) return { matches: [], error: 'onMetadataSearch must return an array of matches' }
  const matches = value
    .filter(isPlainObject)
    .slice(0, MAX_METADATA_MATCHES)
    .map((match) => CustomProviderAdapter.normalizeMatch(match))
    .filter((match) => Object.keys(match).length)
  return { matches }
}

module.exports = {
  PANEL_MAX_ROWS,
  PANEL_MAX_LINKS,
  MAX_METADATA_MATCHES,
  normalizePanel,
  normalizeRouteResponse,
  normalizeMetadataMatches
}
