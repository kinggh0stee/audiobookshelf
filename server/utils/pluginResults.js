const CustomProviderAdapter = require('../providers/CustomProviderAdapter')
const { validateFormFields, validateFormValues } = require('./pluginManifest')

/**
 * Checks for what plugin hooks return: item page panels, API route responses, metadata matches and pages.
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

const PAGE_MAX_BLOCKS = 100
const PAGE_TITLE_MAX_LENGTH = 200
const PAGE_TEXT_MAX_LENGTH = 10000
const PAGE_LABEL_MAX_LENGTH = 200
const PAGE_CELL_MAX_LENGTH = 2000
const PAGE_CONFIRM_MAX_LENGTH = 1000
const PAGE_MAX_STATS = 20
const PAGE_MAX_COLUMNS = 20
const PAGE_MAX_ROWS = 500
const PAGE_MAX_LINKS = 50
const PAGE_MAX_BUTTONS = 10
const PAGE_MAX_ROW_ACTIONS = 5
const PAGE_ACTION_DATA_MAX_LENGTH = 10000
const PAGE_TEXT_STYLES = ['normal', 'muted', 'success', 'warning', 'error']
const PAGE_BUTTON_STYLES = ['primary', 'success', 'error']
const PAGE_BLOCK_TYPES = ['heading', 'text', 'stats', 'table', 'links', 'form', 'buttons']

/**
 * @typedef PluginPageAction a button or a row action
 * @property {string} name
 * @property {string} label
 * @property {'primary'|'success'|'error'} style
 * @property {string|null} confirm asks the user before running the action
 *
 * @typedef PluginPageContent What the onPage hook returns, checked. The client shows all of it as plain text.
 * @property {string|null} title
 * @property {Object[]} blocks heading, text, stats, table, links, form and buttons blocks
 */

/**
 * Check the value an onPage hook returned. Action names (forms, buttons and row actions) must be unique on the page.
 *
 * @param {*} value
 * @returns {{ page: PluginPageContent|null, error?: string }}
 */
function normalizePage(value) {
  if (!isPlainObject(value)) return { page: null, error: 'onPage must return an object: { title, blocks }' }

  /**
   * @param {*} text
   * @param {string} path
   * @param {number} maxLength
   * @param {boolean} required
   */
  const checkText = (text, path, maxLength, required) => {
    if (text === undefined || text === null || text === '') {
      if (required) throw new Error(`"${path}" is required`)
      return null
    }
    if (typeof text !== 'string') throw new Error(`"${path}" must be a string`)
    if (text.length > maxLength) throw new Error(`"${path}" can be at most ${maxLength} characters`)
    return text
  }
  const checkList = (list, path, maxLength) => {
    if (!Array.isArray(list) || list.length > maxLength) throw new Error(`"${path}" must be an array of at most ${maxLength} entries`)
    return list
  }
  const checkCell = (cell, path) => {
    if (cell === undefined || cell === null) return ''
    if (!['string', 'number', 'boolean'].includes(typeof cell)) throw new Error(`"${path}" must be a string, number, boolean or null`)
    const text = String(cell)
    if (text.length > PAGE_CELL_MAX_LENGTH) throw new Error(`"${path}" can be at most ${PAGE_CELL_MAX_LENGTH} characters`)
    return text
  }

  const actionNames = new Set()
  /**
   * @param {*} action
   * @param {string} path
   * @returns {PluginPageAction}
   */
  const checkAction = (action, path) => {
    if (!isPlainObject(action)) throw new Error(`"${path}" must be an object`)
    if (typeof action.name !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(action.name)) throw new Error(`"${path}.name" must start with a letter and contain only letters, numbers, "_" or "-"`)
    if (actionNames.has(action.name)) throw new Error(`"${path}.name" "${action.name}" is used by another action on the page`)
    actionNames.add(action.name)
    const style = action.style ?? 'primary'
    if (!PAGE_BUTTON_STYLES.includes(style)) throw new Error(`"${path}.style" must be one of ${PAGE_BUTTON_STYLES.join(', ')}`)
    return {
      name: action.name,
      label: checkText(action.label, `${path}.label`, PAGE_LABEL_MAX_LENGTH, true),
      style,
      confirm: checkText(action.confirm, `${path}.confirm`, PAGE_CONFIRM_MAX_LENGTH, false)
    }
  }

  try {
    const title = checkText(value.title, 'title', PAGE_TITLE_MAX_LENGTH, false)
    const blocks = checkList(value.blocks ?? [], 'blocks', PAGE_MAX_BLOCKS).map((block, index) => {
      const path = `blocks[${index}]`
      if (!isPlainObject(block) || !PAGE_BLOCK_TYPES.includes(block.type)) throw new Error(`"${path}.type" must be one of ${PAGE_BLOCK_TYPES.join(', ')}`)
      switch (block.type) {
        case 'heading':
          return { type: 'heading', text: checkText(block.text, `${path}.text`, PAGE_TITLE_MAX_LENGTH, true) }
        case 'text': {
          const style = block.style ?? 'normal'
          if (!PAGE_TEXT_STYLES.includes(style)) throw new Error(`"${path}.style" must be one of ${PAGE_TEXT_STYLES.join(', ')}`)
          return { type: 'text', text: checkText(block.text, `${path}.text`, PAGE_TEXT_MAX_LENGTH, true), style }
        }
        case 'stats':
          return {
            type: 'stats',
            items: checkList(block.items, `${path}.items`, PAGE_MAX_STATS).map((item, itemIndex) => {
              if (!isPlainObject(item)) throw new Error(`"${path}.items[${itemIndex}]" must be { label, value }`)
              return { label: checkText(item.label, `${path}.items[${itemIndex}].label`, PAGE_LABEL_MAX_LENGTH, true), value: checkCell(item.value, `${path}.items[${itemIndex}].value`) }
            })
          }
        case 'table': {
          const columns = checkList(block.columns, `${path}.columns`, PAGE_MAX_COLUMNS).map((column, columnIndex) => {
            if (!isPlainObject(column) || typeof column.key !== 'string' || !column.key) throw new Error(`"${path}.columns[${columnIndex}]" must be { key, label }`)
            return { key: column.key, label: checkText(column.label, `${path}.columns[${columnIndex}].label`, PAGE_LABEL_MAX_LENGTH, true) }
          })
          if (!columns.length) throw new Error(`"${path}.columns" must have at least one column`)
          const rowActions = checkList(block.rowActions ?? [], `${path}.rowActions`, PAGE_MAX_ROW_ACTIONS).map((action, actionIndex) => checkAction(action, `${path}.rowActions[${actionIndex}]`))
          const rowIds = new Set()
          const rows = checkList(block.rows ?? [], `${path}.rows`, PAGE_MAX_ROWS).map((row, rowIndex) => {
            const rowPath = `${path}.rows[${rowIndex}]`
            if (!isPlainObject(row)) throw new Error(`"${rowPath}" must be an object with a value for each column key`)
            let id = null
            if (rowActions.length) {
              id = checkText(row.id, `${rowPath}.id`, PAGE_LABEL_MAX_LENGTH, true)
              if (rowIds.has(id)) throw new Error(`"${rowPath}.id" "${id}" is used by another row`)
              rowIds.add(id)
            }
            return { id, cells: columns.map((column) => checkCell(Object.prototype.hasOwnProperty.call(row, column.key) ? row[column.key] : null, `${rowPath}.${column.key}`)) }
          })
          return { type: 'table', columns, rows, rowActions, emptyText: checkText(block.emptyText, `${path}.emptyText`, PAGE_LABEL_MAX_LENGTH, false) }
        }
        case 'links':
          return {
            type: 'links',
            links: checkList(block.links, `${path}.links`, PAGE_MAX_LINKS).map((link, linkIndex) => {
              if (!isPlainObject(link) || !isHttpUrl(link.url)) throw new Error(`"${path}.links[${linkIndex}]" must be { label, url } with an http(s) url`)
              return { label: checkText(link.label, `${path}.links[${linkIndex}].label`, PAGE_LABEL_MAX_LENGTH, true), url: link.url }
            })
          }
        case 'form': {
          // A form is an action: submitting it runs the action with the form's name
          const { name } = checkAction({ name: block.name, label: 'form' }, path)
          const submitLabel = checkText(block.submitLabel, `${path}.submitLabel`, PAGE_LABEL_MAX_LENGTH, false)
          const errors = []
          const formFields = validateFormFields(block.formFields, `${path}.formFields`, errors)
          if (errors.length) throw new Error(errors[0])
          if (!formFields.length) throw new Error(`"${path}.formFields" must have at least one field`)
          if (block.values !== undefined && block.values !== null && !isPlainObject(block.values)) throw new Error(`"${path}.values" must be an object`)
          // Values to show in the form. Password fields always start empty.
          const { values } = validateFormValues(formFields, block.values || {})
          for (const field of formFields) {
            if (field.type === 'password') delete values[field.name]
          }
          return { type: 'form', name, submitLabel, formFields, values }
        }
        case 'buttons':
          return {
            type: 'buttons',
            buttons: checkList(block.buttons, `${path}.buttons`, PAGE_MAX_BUTTONS).map((button, buttonIndex) => {
              const action = checkAction(button, `${path}.buttons[${buttonIndex}]`)
              let data = null
              if (button.data !== undefined && button.data !== null) {
                const json = isPlainObject(button.data) ? JSON.stringify(button.data) : undefined
                if (json === undefined || json.length > PAGE_ACTION_DATA_MAX_LENGTH) throw new Error(`"${path}.buttons[${buttonIndex}].data" must be an object of at most ${PAGE_ACTION_DATA_MAX_LENGTH} characters of JSON`)
                data = JSON.parse(json)
              }
              return { ...action, data }
            })
          }
      }
    })
    return { page: { title, blocks } }
  } catch (error) {
    return { page: null, error: error.message }
  }
}

/**
 * Find an action on a checked page: a form, a button, or a row action with a row
 *
 * @param {PluginPageContent} page
 * @param {string} actionName
 * @param {string|null} rowId
 * @returns {{ type: 'form', form: Object } | { type: 'button', button: Object } | { type: 'row', action: PluginPageAction, rowId: string } | null}
 */
function findPageAction(page, actionName, rowId) {
  for (const block of page.blocks) {
    if (block.type === 'form' && block.name === actionName) return { type: 'form', form: block }
    if (block.type === 'buttons') {
      const button = block.buttons.find((b) => b.name === actionName)
      if (button) return { type: 'button', button }
    }
    if (block.type === 'table') {
      const action = block.rowActions.find((a) => a.name === actionName)
      if (action) return typeof rowId === 'string' && block.rows.some((row) => row.id === rowId) ? { type: 'row', action, rowId } : null
    }
  }
  return null
}

module.exports = {
  PAGE_BLOCK_TYPES,
  PAGE_TEXT_STYLES,
  PAGE_BUTTON_STYLES,
  PANEL_MAX_ROWS,
  PANEL_MAX_LINKS,
  MAX_METADATA_MATCHES,
  normalizePanel,
  normalizeRouteResponse,
  normalizeMetadataMatches,
  normalizePage,
  findPageAction
}
