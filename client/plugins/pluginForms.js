/**
 * Plugin forms and translations, matching server/utils/pluginManifest.js.
 * The server checks every value again. These helpers make the forms show the same fields and rules.
 */

const TEXT_FIELD_TYPES = ['text', 'textarea', 'password']
const DEFAULT_TEXT_MAX_LENGTH = 10000
const DEFAULT_MAX_ITEMS = 100

const hasOwn = (object, key) => !!object && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key)

/**
 * @param {Object} field
 * @returns {boolean} true for fields that hold a list of values
 */
export function isMultiValueField(field) {
  return field.type === 'tags' || !!field.multiple
}

/**
 * @param {Object} field
 * @returns {*} the value of a field that is not filled in
 */
export function getEmptyValue(field) {
  if (field.type === 'checkbox') return false
  if (isMultiValueField(field)) return []
  if (TEXT_FIELD_TYPES.includes(field.type)) return ''
  return null
}

/**
 * @param {Object[]} formFields
 * @returns {Object} default values keyed by field name
 */
export function getFormDefaults(formFields) {
  const values = {}
  for (const field of formFields || []) {
    if (field.type === 'section') continue
    const hasDefault = field.default !== undefined && field.default !== null
    values[field.name] = hasDefault ? JSON.parse(JSON.stringify(field.default)) : getEmptyValue(field)
  }
  return values
}

function isConditionMet(condition, values, shownNames) {
  if (!condition) return true
  // A field that depends on a hidden field is hidden too
  if (!shownNames.has(condition.field)) return false
  const value = values[condition.field]
  return condition.equals.some((expected) => (Array.isArray(value) ? value.includes(expected) : value === expected))
}

/**
 * The fields and sections to show for the current values. A field with "showIf" is shown when the field it
 * depends on is shown and has one of the values. A section with "showIf" hides the fields up to the next section.
 *
 * @param {Object[]} formFields
 * @param {Object} values
 * @returns {Object[]}
 */
export function getShownFields(formFields, values) {
  const shown = []
  const shownNames = new Set()
  let isSectionShown = true
  for (const field of formFields || []) {
    if (field.type === 'section') {
      isSectionShown = isConditionMet(field.showIf, values || {}, shownNames)
      if (isSectionShown) shown.push(field)
      continue
    }
    if (isSectionShown && isConditionMet(field.showIf, values || {}, shownNames)) {
      shownNames.add(field.name)
      shown.push(field)
    }
  }
  return shown
}

/**
 * @param {string} pattern
 * @returns {RegExp|null} the pattern as the server uses it: the whole value must match
 */
function compilePattern(pattern) {
  try {
    return new RegExp(`^(?:${pattern})$`, 'u')
  } catch {
    return null
  }
}

/**
 * The first rule of the field that the value breaks
 *
 * @param {Object} field
 * @param {*} value
 * @param {Object} [options]
 * @param {boolean} [options.hasSavedValue] the password field has a saved value, which an empty value keeps
 * @returns {{ key: string, subs?: Array }|null} key of the message in $strings
 */
export function getFieldError(field, value, { hasSavedValue = false } = {}) {
  if (field.type === 'section') return null
  const required = { key: 'MessagePluginFieldRequired' }

  if (field.type === 'checkbox') return field.required && !value ? required : null

  if (isMultiValueField(field)) {
    const items = Array.isArray(value) ? value : []
    if (field.required && !items.length) return required
    const maxItems = field.maxItems || DEFAULT_MAX_ITEMS
    return items.length > maxItems ? { key: 'MessagePluginFieldMaxItems', subs: [maxItems] } : null
  }

  const isEmpty = value === undefined || value === null || value === '' || (TEXT_FIELD_TYPES.includes(field.type) && typeof value === 'string' && !value.trim())
  if (isEmpty) {
    // An empty password field keeps the saved password. null removes it.
    if (field.type === 'password' && hasSavedValue && value === '') return null
    return field.required ? required : null
  }

  if (field.type === 'number') {
    const num = typeof value === 'string' ? Number(value.trim()) : value
    if (typeof num !== 'number' || !Number.isFinite(num)) return { key: 'MessagePluginFieldNumber' }
    if (field.min !== undefined && num < field.min) return { key: 'MessagePluginFieldMin', subs: [field.min] }
    if (field.max !== undefined && num > field.max) return { key: 'MessagePluginFieldMax', subs: [field.max] }
    return null
  }

  if (TEXT_FIELD_TYPES.includes(field.type) && typeof value === 'string') {
    const maxLength = field.maxLength || DEFAULT_TEXT_MAX_LENGTH
    if (value.length > maxLength) return { key: 'MessagePluginFieldTooLong', subs: [maxLength] }
    if (field.minLength && value.length < field.minLength) return { key: 'MessagePluginFieldTooShort', subs: [field.minLength] }
    if (field.pattern && !compilePattern(field.pattern)?.test(value)) return { key: 'MessagePluginFieldFormat' }
  }
  return null
}

/**
 * @param {Object<string, Object<string, string>>|null} localization root "localization" of a plugin manifest
 * @param {string} languageCode e.g. "de" or "pt-br"
 * @returns {Object<string, string>} the plugin's strings in the language, falling back to the language without region
 */
export function getPluginStrings(localization, languageCode) {
  if (!localization || typeof localization !== 'object' || typeof languageCode !== 'string') return {}
  const code = languageCode.toLowerCase()
  const baseCode = code.split('-')[0]
  const stringsFor = (key) => (hasOwn(localization, key) && localization[key] && typeof localization[key] === 'object' ? localization[key] : {})
  return { ...(baseCode !== code ? stringsFor(baseCode) : {}), ...stringsFor(code) }
}

/**
 * @param {Object<string, string>} strings from getPluginStrings, or "strings" sent with the plugin
 * @param {string} [key] translation key from the manifest, e.g. labelKey
 * @param {*} fallback text from the manifest
 * @returns {*} the translated text, or the fallback
 */
export function translate(strings, key, fallback) {
  if (typeof key !== 'string' || !hasOwn(strings, key)) return fallback
  const text = strings[key]
  return typeof text === 'string' && text ? text : fallback
}

/**
 * @param {Object[]} formFields
 * @param {Object<string, string>} strings
 * @returns {Object[]} copies of the fields with translated label, description, placeholder and option labels
 */
export function translateFormFields(formFields, strings) {
  return (formFields || []).map((field) => {
    const translated = { ...field, label: translate(strings, field.labelKey, field.label) }
    if ('description' in field) translated.description = translate(strings, field.descriptionKey, field.description)
    if ('placeholder' in field) translated.placeholder = translate(strings, field.placeholderKey, field.placeholder)
    if (Array.isArray(field.options)) {
      translated.options = field.options.map((option) => ({ ...option, label: translate(strings, option.labelKey, option.label) }))
    }
    return translated
  })
}

/**
 * @param {Object} extension plugin extension sent to clients
 * @param {Object<string, string>} strings
 * @returns {Object} a copy with translated label, prompt message and prompt form
 */
export function translateExtension(extension, strings) {
  const translated = { ...extension, label: translate(strings, extension.labelKey, extension.label) }
  if (extension.prompt) {
    translated.prompt = {
      ...extension.prompt,
      message: translate(strings, extension.prompt.messageKey, extension.prompt.message),
      formFields: translateFormFields(extension.prompt.formFields, strings)
    }
  }
  return translated
}

/**
 * @param {*} a
 * @param {*} b
 * @returns {boolean} true if the form values are the same
 */
export function isSameValue(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}
