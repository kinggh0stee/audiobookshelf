const semver = require('semver')
const cron = require('../libs/nodeCron')
const ServerEvents = require('../ServerEvents')

/**
 * Validation for plugin manifest.json files and for the form values
 * submitted through a plugin's config page, a user's plugin settings or an extension prompt.
 *
 * Validated manifests are normalized: only known keys are kept and optional
 * keys are filled in, so the rest of the server (and the web client) can rely
 * on their shape. Optional keys added with plugin API version 1 (translation keys,
 * form field rules) are only present when the manifest sets them.
 *
 * @see docs/plugins/README.md
 */

const PLUGIN_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY_REGEX = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
/** Keys of translated strings in "localization" */
const TRANSLATION_KEY_REGEX = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/
/** Language codes as used by the web client, e.g. "de" or "en-us" */
const LANGUAGE_CODE_REGEX = /^[a-z]{2,3}(-[a-z0-9]{2,8}){0,2}$/
/** Ids of libraries and users picked in library and user fields */
const ENTITY_ID_REGEX = /^[A-Za-z0-9_-]{1,100}$/
/** A route path: "/" or segments of letters, numbers, "-", "_", "." and "~", or ":name" parameters */
const ROUTE_PATH_REGEX = /^(\/([A-Za-z0-9_.~-]+|:[A-Za-z][A-Za-z0-9_]{0,63}))+$|^\/$/

const FORM_FIELD_TYPES = ['text', 'textarea', 'password', 'number', 'checkbox', 'select', 'library', 'user', 'tags', 'section']
const TEXT_FIELD_TYPES = ['text', 'textarea', 'password']
/** Field types that can set "multiple": true to pick more than one value */
const MULTIPLE_FIELD_TYPES = ['select', 'library', 'user']
/** Text values can be at most this long unless the field sets maxLength */
const DEFAULT_TEXT_MAX_LENGTH = 10000
/** Highest maxLength a field can set */
const TEXT_MAX_LENGTH_LIMIT = 100000
/** Fields with more than one value (tags and "multiple") can have this many values unless the field sets maxItems */
const DEFAULT_MAX_ITEMS = 100
const MAX_ITEMS_LIMIT = 1000
const TAG_MAX_LENGTH = 200

const EXTENSION_TARGETS = ['item.detail.actions', 'item.card.actions', 'item.detail.panel', 'episode.actions', 'library.toolbar.actions', 'series.actions', 'author.actions']
/** Targets that plugins without "apiVersion": 1 can use */
const API_V0_EXTENSION_TARGETS = ['item.detail.actions']
/** Targets that show content from the plugin instead of running an action */
const PANEL_EXTENSION_TARGETS = ['item.detail.panel']
const ACCOUNT_TYPES = ['root', 'admin', 'user', 'guest']
const ROUTE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
/** Who can call a plugin route */
const ROUTE_ACCESS = ['user', 'admin', 'root']
const METADATA_PROVIDER_MEDIA_TYPES = ['book']

const MAX_JOBS = 20
const MAX_ROUTES = 50
const MAX_METADATA_PROVIDERS = 10
const MAX_PAGES = 20
const MAX_NETWORK_HOSTS = 50
/** Who can open a plugin page */
const PAGE_ACCESS = ['user', 'admin', 'root']
/** Names of Material Symbols icons, e.g. "bar_chart" */
const ICON_REGEX = /^[a-z0-9_]{1,50}$/
/** Folder of a plugin with the files of its HTML pages */
const PLUGIN_UI_FOLDER = 'ui'
/** A file in the "ui" folder: segments of letters, numbers, "_", "-" and ".", not starting with "." */
const UI_FILE_REGEX = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,99}){0,9}$/
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
/**
 * A host a plugin can connect to: "*" for any host, or a host name or IP address with an optional port.
 * "*.example.com" is any subdomain of example.com. IPv6 addresses are in brackets: "[::1]:8080".
 */
const NETWORK_HOST_REGEX = new RegExp(`^(?:\\*|(?:\\*\\.)?${HOST_LABEL}(?:\\.${HOST_LABEL})*|\\[[0-9a-f:.]+\\])(?::(\\d{1,5}))?$`)
/** The "localization" object can be at most this many characters of JSON */
const LOCALIZATION_MAX_LENGTH = 256 * 1024

/**
 * Plugin API versions this server can run. A manifest without "apiVersion" is version 0,
 * the API from discussion #3744, where hooks get server internals.
 */
const SUPPORTED_API_VERSIONS = [0, 1]

/**
 * @typedef PluginFormFieldOption
 * @property {string} value
 * @property {string} label
 * @property {string} [labelKey]
 *
 * @typedef PluginFormFieldCondition Show the field only when another field has one of these values
 * @property {string} field name of an earlier field in the same form
 * @property {(string|number|boolean)[]} equals
 *
 * @typedef PluginFormField
 * @property {string} [name] every field but sections
 * @property {'text'|'textarea'|'password'|'number'|'checkbox'|'select'|'library'|'user'|'tags'|'section'} type
 * @property {string} label
 * @property {string} [labelKey]
 * @property {string|null} description
 * @property {string} [descriptionKey]
 * @property {string|null} placeholder
 * @property {string} [placeholderKey]
 * @property {boolean} required
 * @property {*} default
 * @property {PluginFormFieldOption[]} [options] only for select
 * @property {boolean} [multiple] select, library and user fields with more than one value
 * @property {number} [maxLength] only for text, textarea and password (defaults to DEFAULT_TEXT_MAX_LENGTH)
 * @property {number} [minLength] only for text, textarea and password
 * @property {string} [pattern] only for text, textarea and password: a regular expression the whole value must match
 * @property {number} [min] only for number
 * @property {number} [max] only for number
 * @property {number} [maxItems] only for tags and multiple fields (defaults to DEFAULT_MAX_ITEMS)
 * @property {PluginFormFieldCondition} [showIf]
 *
 * @typedef PluginExtensionPrompt
 * @property {string|null} message
 * @property {string} [messageKey]
 * @property {PluginFormField[]} formFields
 *
 * @typedef PluginExtension
 * @property {string} name
 * @property {string} target
 * @property {string} label
 * @property {string} [labelKey]
 * @property {PluginExtensionPrompt|null} prompt
 * @property {string[]|null} restrictToAccountTypes
 *
 * @typedef PluginConfigDefinition
 * @property {string|null} description
 * @property {string} [descriptionKey]
 * @property {PluginFormField[]} formFields
 *
 * @typedef PluginJob A scheduled job, run by the plugin's onJob hook
 * @property {string} name
 * @property {string} label
 * @property {string} [labelKey]
 * @property {string|null} description
 * @property {string} [descriptionKey]
 * @property {string} schedule cron expression with 5 fields
 *
 * @typedef PluginRoute An API route, handled by the plugin's onRequest hook
 * @property {'GET'|'POST'|'PUT'|'PATCH'|'DELETE'} method
 * @property {string} path
 * @property {'user'|'admin'|'root'} access
 *
 * @typedef PluginMetadataProvider A metadata provider, searched by the plugin's onMetadataSearch hook
 * @property {string} name
 * @property {string} label
 * @property {'book'} mediaType
 *
 * @typedef {string|{ configField: string }} PluginNetworkHost A host pattern (see NETWORK_HOST_REGEX), or the host of the URL saved in a text field of "config"
 *
 * @typedef PluginPermissions What a plugin can do besides answering its own hooks. Shown to the root user before the plugin is approved.
 * @property {PluginNetworkHost[]} network hosts the plugin can connect to
 * @property {string[]} events server events the plugin can subscribe to
 * @property {boolean} libraryItems read any library item with context.libraryItems.get
 * @property {boolean} users look up user accounts with context.users.get
 * @property {boolean} fullAccess runs inside the server process with context.internals. Always true for plugins without "apiVersion": 1.
 * @property {boolean} htmlPages shows pages with its own HTML and scripts, in a sandboxed frame
 *
 * @typedef PluginPage A page the web app shows, with content from the plugin's onPage hook, or an HTML file of the plugin
 * @property {string} name
 * @property {string} label
 * @property {string} [labelKey]
 * @property {string|null} icon Material Symbols icon name
 * @property {'user'|'admin'|'root'} access
 * @property {string|null} html a file in the plugin's "ui" folder, shown in a sandboxed frame instead of blocks from onPage
 *
 * @typedef PluginManifest
 * @property {string} id
 * @property {string} name
 * @property {string} version
 * @property {string|null} description
 * @property {string} [descriptionKey]
 * @property {string|null} owner
 * @property {string|null} repositoryUrl
 * @property {string|null} documentationUrl
 * @property {string|null} requiredServerVersion
 * @property {number} apiVersion 0 when the manifest has none
 * @property {PluginPermissions} permissions
 * @property {PluginPage[]} pages
 * @property {Object<string, Object<string, string>>|null} localization translated strings by language code
 * @property {PluginConfigDefinition|null} config settings for admins
 * @property {PluginConfigDefinition|null} userConfig settings each user sets for themselves
 * @property {PluginExtension[]} extensions
 * @property {PluginJob[]} jobs
 * @property {PluginRoute[]} routes
 * @property {PluginMetadataProvider[]} metadataProviders
 */

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && !!value.trim()
const isScalar = (value) => typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))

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
 * @param {*} value
 * @param {string} path
 * @param {string[]} errors
 * @returns {string|null}
 */
function optionalString(value, path, errors) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    errors.push(`"${path}" must be a string`)
    return null
  }
  return value
}

/**
 * @param {*} value
 * @param {string} path
 * @param {string[]} errors
 * @returns {string|null}
 */
function optionalUrl(value, path, errors) {
  if (value === undefined || value === null || value === '') return null
  if (!isHttpUrl(value)) {
    errors.push(`"${path}" must be an http(s) url`)
    return null
  }
  return value
}

/**
 * Copy the translation keys that are set (e.g. labelKey) from `source` to `target`
 *
 * @param {Object} source
 * @param {Object} target
 * @param {string[]} keys
 * @param {string} path
 * @param {string[]} errors
 */
function copyTranslationKeys(source, target, keys, path, errors) {
  for (const key of keys) {
    const value = source[key]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string' || !TRANSLATION_KEY_REGEX.test(value)) {
      errors.push(`"${path ? `${path}.` : ''}${key}" must start with a letter and contain only letters, numbers, ".", "_" or "-"`)
      continue
    }
    target[key] = value
  }
}

/**
 * @param {*} pattern
 * @returns {RegExp|null} the pattern anchored to the whole value, as in the HTML pattern attribute
 */
function compilePattern(pattern) {
  try {
    return new RegExp(`^(?:${pattern})$`, 'u')
  } catch {
    return null
  }
}

/**
 * @param {*} value
 * @returns {boolean} a valid id for library and user fields
 */
function isEntityId(value) {
  return typeof value === 'string' && ENTITY_ID_REGEX.test(value)
}

/**
 * @param {PluginFormField} field
 * @returns {boolean} the field value is a list
 */
function isMultiValueField(field) {
  return field.type === 'tags' || !!field.multiple
}

/**
 * @param {PluginFormField} field
 * @returns {*} the value of a field left empty
 */
function getEmptyValue(field) {
  if (field.type === 'checkbox') return false
  if (isMultiValueField(field)) return []
  if (TEXT_FIELD_TYPES.includes(field.type)) return ''
  return null
}

/**
 * Check one value for a form field and coerce it to the field type where unambiguous
 *
 * @param {PluginFormField} field
 * @param {*} input
 * @param {boolean} required
 * @returns {{ value?: *, error?: string }}
 */
function checkFieldValue(field, input, required) {
  const label = field.label

  if (field.type === 'checkbox') {
    const value = input === undefined || input === null || input === '' ? false : input
    if (typeof value !== 'boolean') return { error: `"${label}" must be true or false` }
    if (required && !value) return { error: `"${label}" is required` }
    return { value }
  }

  if (isMultiValueField(field)) {
    let list = input === undefined || input === null || input === '' ? [] : input
    if (!Array.isArray(list)) list = [list]
    const items = []
    for (const listItem of list) {
      if (typeof listItem !== 'string') return { error: `"${label}" must be a list of text values` }
      const item = field.type === 'tags' ? listItem.trim() : listItem
      if (!item || items.includes(item)) continue
      if (field.type === 'tags' && item.length > TAG_MAX_LENGTH) {
        return { error: `Each value of "${label}" must be at most ${TAG_MAX_LENGTH} characters` }
      }
      if (field.type === 'select' && !field.options.some((opt) => opt.value === item)) {
        return { error: `"${label}" can only contain ${field.options.map((opt) => opt.value).join(', ')}` }
      }
      if ((field.type === 'library' || field.type === 'user') && !isEntityId(item)) {
        return { error: `"${label}" has an invalid id` }
      }
      items.push(item)
    }
    const maxItems = field.maxItems || DEFAULT_MAX_ITEMS
    if (items.length > maxItems) return { error: `"${label}" can have at most ${maxItems} values` }
    if (required && !items.length) return { error: `"${label}" is required` }
    return { value: items }
  }

  if (input === undefined || input === null || input === '') {
    if (required) return { error: `"${label}" is required` }
    return { value: getEmptyValue(field) }
  }

  switch (field.type) {
    case 'number': {
      const num = typeof input === 'string' ? Number(input.trim()) : input
      if (typeof num !== 'number' || !Number.isFinite(num)) return { error: `"${label}" must be a number` }
      if (field.min !== undefined && num < field.min) return { error: `"${label}" must be at least ${field.min}` }
      if (field.max !== undefined && num > field.max) return { error: `"${label}" must be at most ${field.max}` }
      return { value: num }
    }
    case 'select':
      if (!(field.options || []).some((opt) => opt.value === input)) {
        return { error: `"${label}" must be one of ${(field.options || []).map((opt) => opt.value).join(', ')}` }
      }
      return { value: input }
    case 'library':
    case 'user':
      if (!isEntityId(input)) return { error: `"${label}" has an invalid id` }
      return { value: input }
    default: {
      if (typeof input !== 'string') return { error: `"${label}" must be a string` }
      if (required && !input.trim()) return { error: `"${label}" is required` }
      const maxLength = field.maxLength || DEFAULT_TEXT_MAX_LENGTH
      if (input.length > maxLength) return { error: `"${label}" must be at most ${maxLength} characters` }
      if (field.minLength && input.length < field.minLength) return { error: `"${label}" must be at least ${field.minLength} characters` }
      if (field.pattern && !compilePattern(field.pattern)?.test(input)) return { error: `"${label}" is not in the expected format` }
      return { value: input }
    }
  }
}

/**
 * @param {PluginFormFieldCondition} [condition]
 * @param {Object<string, *>} values values of the fields before it
 * @param {Set<string>} shownNames names of the fields before it that are shown
 * @returns {boolean} false when the condition is not met
 */
function isConditionMet(condition, values, shownNames) {
  if (!condition) return true
  // A field that depends on a hidden field is hidden too
  if (!shownNames.has(condition.field)) return false
  const value = values[condition.field]
  return condition.equals.some((expected) => (Array.isArray(value) ? value.includes(expected) : value === expected))
}

/**
 * Check the rules a field sets (min, max, minLength, pattern, maxItems, multiple) and copy them to the normalized field
 *
 * @param {Object} field
 * @param {PluginFormField} normalizedField
 * @param {string} fieldPath
 * @param {string[]} errors
 */
function validateFieldRules(field, normalizedField, fieldPath, errors) {
  const isSet = (key) => field[key] !== undefined && field[key] !== null
  const onlyFor = (key, types) => {
    if (!isSet(key)) return false
    if (!types.includes(field.type)) {
      errors.push(`"${fieldPath}.${key}" is only allowed for ${types.join(', ')} fields`)
      return false
    }
    return true
  }

  if (onlyFor('maxLength', TEXT_FIELD_TYPES)) {
    if (!Number.isInteger(field.maxLength) || field.maxLength < 1 || field.maxLength > TEXT_MAX_LENGTH_LIMIT) {
      errors.push(`"${fieldPath}.maxLength" must be a whole number from 1 to ${TEXT_MAX_LENGTH_LIMIT}`)
    }
  }
  if (TEXT_FIELD_TYPES.includes(field.type)) normalizedField.maxLength = field.maxLength ?? DEFAULT_TEXT_MAX_LENGTH

  if (onlyFor('minLength', TEXT_FIELD_TYPES)) {
    if (!Number.isInteger(field.minLength) || field.minLength < 0 || field.minLength > normalizedField.maxLength) {
      errors.push(`"${fieldPath}.minLength" must be a whole number from 0 to maxLength`)
    } else if (field.minLength > 0) {
      normalizedField.minLength = field.minLength
    }
  }

  if (onlyFor('pattern', TEXT_FIELD_TYPES)) {
    if (typeof field.pattern !== 'string' || !field.pattern || !compilePattern(field.pattern)) {
      errors.push(`"${fieldPath}.pattern" must be a valid regular expression`)
    } else {
      normalizedField.pattern = field.pattern
    }
  }

  for (const key of ['min', 'max']) {
    if (!onlyFor(key, ['number'])) continue
    if (typeof field[key] !== 'number' || !Number.isFinite(field[key])) {
      errors.push(`"${fieldPath}.${key}" must be a number`)
    } else {
      normalizedField[key] = field[key]
    }
  }
  if (normalizedField.min !== undefined && normalizedField.max !== undefined && normalizedField.min > normalizedField.max) {
    errors.push(`"${fieldPath}.min" must not be greater than "max"`)
  }

  if (onlyFor('multiple', MULTIPLE_FIELD_TYPES)) {
    if (typeof field.multiple !== 'boolean') {
      errors.push(`"${fieldPath}.multiple" must be a boolean`)
    } else if (field.multiple) {
      normalizedField.multiple = true
    }
  }

  if (isSet('maxItems')) {
    if (!isMultiValueField(normalizedField)) {
      errors.push(`"${fieldPath}.maxItems" is only allowed for tags fields and fields with "multiple": true`)
    } else if (!Number.isInteger(field.maxItems) || field.maxItems < 1 || field.maxItems > MAX_ITEMS_LIMIT) {
      errors.push(`"${fieldPath}.maxItems" must be a whole number from 1 to ${MAX_ITEMS_LIMIT}`)
    } else {
      normalizedField.maxItems = field.maxItems
    }
  }
}

/**
 * @param {*} formFields
 * @param {string} path
 * @param {string[]} errors
 * @param {Object} [options]
 * @param {boolean} [options.allowUserFields] user pickers list the server's users, so they are only allowed in forms for admins
 * @returns {PluginFormField[]}
 */
function validateFormFields(formFields, path, errors, { allowUserFields = false } = {}) {
  if (formFields === undefined || formFields === null) return []
  if (!Array.isArray(formFields)) {
    errors.push(`"${path}" must be an array`)
    return []
  }

  /** @type {Map<string, PluginFormField>} */
  const fieldsByName = new Map()
  /** @type {PluginFormField[]} */
  const normalized = []
  formFields.forEach((field, index) => {
    const fieldPath = `${path}[${index}]`
    if (!isPlainObject(field)) {
      errors.push(`"${fieldPath}" must be an object`)
      return
    }

    const errorCount = errors.length
    const isSection = field.type === 'section'
    if (!FORM_FIELD_TYPES.includes(field.type)) {
      errors.push(`"${fieldPath}.type" must be one of ${FORM_FIELD_TYPES.join(', ')}`)
    } else if (field.type === 'user' && !allowUserFields) {
      errors.push(`"${fieldPath}.type" "user" is only allowed in "config", the settings for admins`)
    }
    if (!isSection) {
      if (typeof field.name !== 'string' || !KEY_REGEX.test(field.name)) {
        errors.push(`"${fieldPath}.name" must start with a letter and contain only letters, numbers, "_" or "-"`)
      } else if (fieldsByName.has(field.name)) {
        errors.push(`"${fieldPath}.name" "${field.name}" is used more than once`)
      }
    }
    if (!isNonEmptyString(field.label)) {
      errors.push(`"${fieldPath}.label" is required`)
    }
    if (field.required !== undefined && typeof field.required !== 'boolean') {
      errors.push(`"${fieldPath}.required" must be a boolean`)
    }

    /** @type {PluginFormFieldOption[]} */
    const options = []
    if (field.type === 'select') {
      if (!Array.isArray(field.options) || !field.options.length) {
        errors.push(`"${fieldPath}.options" must be a non-empty array for select fields`)
      } else {
        field.options.forEach((opt, optIndex) => {
          if (typeof opt === 'string') {
            options.push({ value: opt, label: opt })
          } else if (isPlainObject(opt) && typeof opt.value === 'string' && isNonEmptyString(opt.label)) {
            const option = { value: opt.value, label: opt.label }
            copyTranslationKeys(opt, option, ['labelKey'], `${fieldPath}.options[${optIndex}]`, errors)
            options.push(option)
          } else {
            errors.push(`"${fieldPath}.options[${optIndex}]" must be a string or an object with string "value" and "label"`)
          }
        })
      }
    }

    const description = optionalString(field.description, `${fieldPath}.description`, errors)
    const placeholder = optionalString(field.placeholder, `${fieldPath}.placeholder`, errors)
    if (errors.length !== errorCount) return

    /** @type {PluginFormField} */
    const normalizedField = isSection
      ? { type: 'section', label: field.label, description }
      : {
          name: field.name,
          type: field.type,
          label: field.label,
          description,
          placeholder,
          required: !!field.required,
          default: null
        }
    copyTranslationKeys(field, normalizedField, isSection ? ['labelKey', 'descriptionKey'] : ['labelKey', 'descriptionKey', 'placeholderKey'], fieldPath, errors)
    if (field.type === 'select') normalizedField.options = options
    if (!isSection) validateFieldRules(field, normalizedField, fieldPath, errors)

    if (field.showIf !== undefined && field.showIf !== null) {
      const condition = field.showIf
      const otherField = isPlainObject(condition) && typeof condition.field === 'string' ? fieldsByName.get(condition.field) : null
      const equals = isPlainObject(condition) ? (Array.isArray(condition.equals) ? condition.equals : [condition.equals]) : []
      if (!otherField || otherField.type === 'password') {
        errors.push(`"${fieldPath}.showIf.field" must be the name of an earlier field in the same form that is not a password`)
      } else if (!equals.length || !equals.every(isScalar)) {
        errors.push(`"${fieldPath}.showIf.equals" must be a string, number or boolean, or a list of them`)
      } else {
        normalizedField.showIf = { field: otherField.name, equals }
      }
    }
    if (errors.length !== errorCount) return

    if (!isSection && field.default !== undefined && field.default !== null) {
      if (field.type === 'library' || field.type === 'user') {
        errors.push(`"${fieldPath}.default" is not allowed for ${field.type} fields`)
        return
      }
      const { value, error } = checkFieldValue(normalizedField, field.default, false)
      if (error || (isMultiValueField(normalizedField) && !Array.isArray(field.default))) {
        errors.push(`"${fieldPath}.default" is not a valid value for the field${error ? `: ${error}` : ''}`)
        return
      }
      normalizedField.default = value
    }

    if (!isSection) fieldsByName.set(normalizedField.name, normalizedField)
    normalized.push(normalizedField)
  })
  return normalized
}

/**
 * @param {*} config
 * @param {string} path
 * @param {string[]} errors
 * @param {Object} options
 * @param {boolean} options.allowUserFields
 * @param {boolean} [options.requireFields] the form must have at least one field that is not a section
 * @returns {PluginConfigDefinition|null}
 */
function validateConfigDefinition(config, path, errors, { allowUserFields, requireFields = false }) {
  if (config === undefined || config === null) return null
  if (!isPlainObject(config)) {
    errors.push(`"${path}" must be an object`)
    return null
  }
  const errorCount = errors.length
  /** @type {PluginConfigDefinition} */
  const definition = {
    description: optionalString(config.description, `${path}.description`, errors),
    formFields: validateFormFields(config.formFields, `${path}.formFields`, errors, { allowUserFields })
  }
  copyTranslationKeys(config, definition, ['descriptionKey'], path, errors)
  if (requireFields && errors.length === errorCount && !definition.formFields.some((field) => field.type !== 'section')) {
    errors.push(`"${path}.formFields" must have at least one field`)
  }
  return definition
}

/**
 * Check a list in the manifest where each entry has a unique "name"
 *
 * @param {*} list
 * @param {string} key name of the list in the manifest
 * @param {number} maxLength
 * @param {string[]} errors
 * @param {(entry: Object, path: string) => Object|null} validateEntry returns the normalized entry, or null after adding errors
 * @returns {Object[]}
 */
function validateNamedList(list, key, maxLength, errors, validateEntry) {
  if (list === undefined || list === null) return []
  if (!Array.isArray(list)) {
    errors.push(`"${key}" must be an array`)
    return []
  }
  if (list.length > maxLength) {
    errors.push(`"${key}" can have at most ${maxLength} entries`)
    return []
  }

  const names = new Set()
  const normalized = []
  list.forEach((entry, index) => {
    const path = `${key}[${index}]`
    if (!isPlainObject(entry)) {
      errors.push(`"${path}" must be an object`)
      return
    }
    const errorCount = errors.length
    if (typeof entry.name !== 'string' || !KEY_REGEX.test(entry.name)) {
      errors.push(`"${path}.name" must start with a letter and contain only letters, numbers, "_" or "-"`)
    } else if (names.has(entry.name)) {
      errors.push(`"${path}.name" "${entry.name}" is used more than once`)
    } else {
      names.add(entry.name)
    }
    const normalizedEntry = validateEntry(entry, path)
    if (normalizedEntry && errors.length === errorCount) normalized.push(normalizedEntry)
  })
  return normalized
}

/**
 * @param {*} extensions
 * @param {number} apiVersion
 * @param {string[]} errors
 * @returns {PluginExtension[]}
 */
function validateExtensions(extensions, apiVersion, errors) {
  return validateNamedList(extensions, 'extensions', Infinity, errors, (extension, path) => {
    const errorCount = errors.length
    if (!EXTENSION_TARGETS.includes(extension.target)) {
      errors.push(`"${path}.target" must be one of ${EXTENSION_TARGETS.join(', ')}`)
    } else if (apiVersion < 1 && !API_V0_EXTENSION_TARGETS.includes(extension.target)) {
      errors.push(`"${path}.target" "${extension.target}" needs "apiVersion": 1`)
    }
    if (!isNonEmptyString(extension.label)) {
      errors.push(`"${path}.label" is required`)
    }

    /** @type {PluginExtensionPrompt|null} */
    let prompt = null
    if (extension.prompt !== undefined && extension.prompt !== null) {
      if (PANEL_EXTENSION_TARGETS.includes(extension.target)) {
        errors.push(`"${path}.prompt" is not allowed for "${extension.target}"`)
      } else if (!isPlainObject(extension.prompt)) {
        errors.push(`"${path}.prompt" must be an object`)
      } else {
        prompt = {
          message: optionalString(extension.prompt.message, `${path}.prompt.message`, errors),
          formFields: validateFormFields(extension.prompt.formFields, `${path}.prompt.formFields`, errors)
        }
        copyTranslationKeys(extension.prompt, prompt, ['messageKey'], `${path}.prompt`, errors)
        if (!prompt.message && !prompt.formFields.length && errors.length === errorCount) {
          errors.push(`"${path}.prompt" must have a "message" or "formFields"`)
        }
      }
    }

    /** @type {string[]|null} */
    let restrictToAccountTypes = null
    if (extension.restrictToAccountTypes !== undefined && extension.restrictToAccountTypes !== null) {
      const types = extension.restrictToAccountTypes
      if (!Array.isArray(types) || !types.length || types.some((t) => !ACCOUNT_TYPES.includes(t))) {
        errors.push(`"${path}.restrictToAccountTypes" must be a non-empty array of ${ACCOUNT_TYPES.join(', ')}`)
      } else {
        restrictToAccountTypes = [...new Set(types)]
      }
    }

    /** @type {PluginExtension} */
    const normalized = {
      name: extension.name,
      target: extension.target,
      label: extension.label,
      prompt,
      restrictToAccountTypes
    }
    copyTranslationKeys(extension, normalized, ['labelKey'], path, errors)
    return normalized
  })
}

/**
 * @param {*} jobs
 * @param {string[]} errors
 * @returns {PluginJob[]}
 */
function validateJobs(jobs, errors) {
  return validateNamedList(jobs, 'jobs', MAX_JOBS, errors, (job, path) => {
    if (!isNonEmptyString(job.label)) {
      errors.push(`"${path}.label" is required`)
    }
    if (typeof job.schedule !== 'string' || job.schedule.trim().split(/\s+/).length !== 5 || !cron.validate(job.schedule.trim())) {
      errors.push(`"${path}.schedule" must be a cron expression with 5 fields (minute hour day month weekday), e.g. "0 3 * * *"`)
    }
    /** @type {PluginJob} */
    const normalized = {
      name: job.name,
      label: job.label,
      description: optionalString(job.description, `${path}.description`, errors),
      schedule: typeof job.schedule === 'string' ? job.schedule.trim().replace(/\s+/g, ' ') : job.schedule
    }
    copyTranslationKeys(job, normalized, ['labelKey', 'descriptionKey'], path, errors)
    return normalized
  })
}

/**
 * @param {string} path a route path
 * @param {string} otherPath
 * @returns {boolean} every request that matches otherPath matches path too
 */
function coversRoutePath(path, otherPath) {
  const segments = path.split('/')
  const otherSegments = otherPath.split('/')
  return segments.length === otherSegments.length && segments.every((segment, index) => (segment.startsWith(':') ? otherSegments[index] !== '' : segment === otherSegments[index]))
}

/**
 * @param {*} routes
 * @param {string[]} errors
 * @returns {PluginRoute[]}
 */
function validateRoutes(routes, errors) {
  if (routes === undefined || routes === null) return []
  if (!Array.isArray(routes)) {
    errors.push('"routes" must be an array')
    return []
  }
  if (routes.length > MAX_ROUTES) {
    errors.push(`"routes" can have at most ${MAX_ROUTES} entries`)
    return []
  }

  const seen = new Set()
  /** @type {PluginRoute[]} */
  const normalized = []
  routes.forEach((route, index) => {
    const path = `routes[${index}]`
    if (!isPlainObject(route)) {
      errors.push(`"${path}" must be an object`)
      return
    }
    const errorCount = errors.length
    const method = typeof route.method === 'string' ? route.method.toUpperCase() : route.method
    if (!ROUTE_METHODS.includes(method)) {
      errors.push(`"${path}.method" must be one of ${ROUTE_METHODS.join(', ')}`)
    }
    if (typeof route.path !== 'string' || route.path.length > 200 || !ROUTE_PATH_REGEX.test(route.path) || route.path.split('/').some((segment) => /^\.+$/.test(segment))) {
      errors.push(`"${path}.path" must start with "/" and contain only path segments of letters, numbers, "-", "_", "." and "~", or ":name" parameters`)
    } else {
      const paramNames = route.path.split('/').filter((segment) => segment.startsWith(':'))
      if (new Set(paramNames).size !== paramNames.length) {
        errors.push(`"${path}.path" uses a parameter name more than once`)
      }
    }
    const access = route.access === undefined || route.access === null ? 'admin' : route.access
    if (!ROUTE_ACCESS.includes(access)) {
      errors.push(`"${path}.access" must be one of ${ROUTE_ACCESS.join(', ')}`)
    }
    if (errors.length !== errorCount) return

    // "/items/:id" and "/items/:itemId" match the same requests
    const shape = `${method} ${route.path.replace(/:[A-Za-z0-9_]+/g, ':')}`
    if (seen.has(shape)) {
      errors.push(`"${path}" matches the same requests as an earlier route`)
      return
    }
    seen.add(shape)
    // Routes are tried in order, so with "/items/:id" first, "/items/export" would never be used: requests
    // for it would get the access of the first route
    const earlier = normalized.find((other) => other.method === method && coversRoutePath(other.path, route.path))
    if (earlier) {
      errors.push(`"${path}" is never used, because "${earlier.path}" before it matches the same requests. Put "${route.path}" first.`)
      return
    }
    normalized.push({ method, path: route.path, access })
  })
  return normalized
}

/**
 * @param {*} providers
 * @param {string[]} errors
 * @returns {PluginMetadataProvider[]}
 */
function validateMetadataProviders(providers, errors) {
  return validateNamedList(providers, 'metadataProviders', MAX_METADATA_PROVIDERS, errors, (provider, path) => {
    if (!isNonEmptyString(provider.label)) {
      errors.push(`"${path}.label" is required`)
    }
    const mediaType = provider.mediaType ?? 'book'
    if (!METADATA_PROVIDER_MEDIA_TYPES.includes(mediaType)) {
      errors.push(`"${path}.mediaType" must be one of ${METADATA_PROVIDER_MEDIA_TYPES.join(', ')}`)
    }
    return { name: provider.name, label: provider.label, mediaType }
  })
}

/**
 * @param {*} value
 * @returns {string|null} a valid host pattern in lower case, without a trailing dot
 */
function normalizeNetworkHost(value) {
  if (typeof value !== 'string') return null
  const host = value
    .trim()
    .toLowerCase()
    .replace(/\.(?=:\d+$|$)/, '')
  if (!host || host.length > 300) return null
  const match = host.match(NETWORK_HOST_REGEX)
  if (!match) return null
  if (match[1] !== undefined && (Number(match[1]) < 1 || Number(match[1]) > 65535)) return null
  return host
}

/**
 * Validate the "permissions" of a manifest or of a release in a repository index
 *
 * @param {*} permissions
 * @param {number} apiVersion
 * @param {string[]} errors
 * @param {Object} [options]
 * @param {PluginFormField[]|null} [options.configFormFields] fields of "config", to check { configField } hosts. null skips the check.
 * @param {string} [options.path]
 * @returns {PluginPermissions}
 */
function validatePermissions(permissions, apiVersion, errors, { configFormFields = null, path = 'permissions' } = {}) {
  /** @type {PluginPermissions} */
  const normalized = { network: [], events: [], libraryItems: false, users: false, fullAccess: false, htmlPages: false }
  if (apiVersion < 1) {
    // Plugins written for API version 0 get server internals, so they always run inside the server
    if (permissions !== undefined && permissions !== null) errors.push(`"${path}" needs "apiVersion": 1`)
    return { ...normalized, fullAccess: true }
  }
  if (permissions === undefined || permissions === null) return normalized
  if (!isPlainObject(permissions)) {
    errors.push(`"${path}" must be an object`)
    return normalized
  }

  const unknownKeys = Object.keys(permissions).filter((key) => !(key in normalized))
  if (unknownKeys.length) errors.push(`"${path}" has unknown permissions: ${unknownKeys.join(', ')}. Known permissions: ${Object.keys(normalized).join(', ')}`)

  for (const key of ['libraryItems', 'users', 'fullAccess', 'htmlPages']) {
    if (permissions[key] === undefined || permissions[key] === null) continue
    if (typeof permissions[key] !== 'boolean') errors.push(`"${path}.${key}" must be true or false`)
    else normalized[key] = permissions[key]
  }

  if (permissions.events !== undefined && permissions.events !== null) {
    if (!Array.isArray(permissions.events) || permissions.events.some((name) => !ServerEvents.isKnownEvent(name))) {
      errors.push(`"${path}.events" must be an array of server events: ${ServerEvents.eventNames.join(', ')}`)
    } else {
      normalized.events = [...new Set(permissions.events)]
    }
  }

  if (permissions.network !== undefined && permissions.network !== null) {
    if (!Array.isArray(permissions.network)) {
      errors.push(`"${path}.network" must be an array`)
    } else if (permissions.network.length > MAX_NETWORK_HOSTS) {
      errors.push(`"${path}.network" can have at most ${MAX_NETWORK_HOSTS} entries`)
    } else {
      permissions.network.forEach((entry, index) => {
        const entryPath = `${path}.network[${index}]`
        if (isPlainObject(entry)) {
          if (Object.keys(entry).length !== 1 || typeof entry.configField !== 'string' || !KEY_REGEX.test(entry.configField)) {
            errors.push(`"${entryPath}" must be a host or { "configField": "name of a config field" }`)
            return
          }
          if (configFormFields) {
            const field = configFormFields.find((f) => f.name === entry.configField)
            if (!field || !TEXT_FIELD_TYPES.includes(field.type)) {
              errors.push(`"${entryPath}.configField" must be the name of a text or password field in "config"`)
              return
            }
          }
          if (!normalized.network.some((n) => isPlainObject(n) && n.configField === entry.configField)) normalized.network.push({ configField: entry.configField })
          return
        }
        const host = normalizeNetworkHost(entry)
        if (!host) {
          errors.push(`"${entryPath}" must be a host name or IP address with an optional port, like "api.example.com", "*.example.com", "localhost:8080" or "[::1]:8080", or "*" for any host`)
          return
        }
        if (!normalized.network.includes(host)) normalized.network.push(host)
      })
    }
  }
  return normalized
}

/**
 * @param {PluginPermissions} permissions
 * @param {PluginPermissions|null} approved permissions that were approved before, or null
 * @returns {PluginPermissions|null} the permissions in `permissions` that `approved` does not have, null if there are none
 */
function getUnapprovedPermissions(permissions, approved) {
  const base = approved || { network: [], events: [], libraryItems: false, users: false, fullAccess: false, htmlPages: false }
  // Full access includes every other permission
  if (base.fullAccess) return null
  const hostKey = (host) => (typeof host === 'string' ? host : `config:${host.configField}`)
  const approvedHosts = new Set(base.network.map(hostKey))
  /** @type {PluginPermissions} */
  const added = {
    network: base.network.includes('*') ? [] : permissions.network.filter((host) => !approvedHosts.has(hostKey(host))),
    events: permissions.events.filter((name) => !base.events.includes(name)),
    libraryItems: permissions.libraryItems && !base.libraryItems,
    users: permissions.users && !base.users,
    fullAccess: permissions.fullAccess && !base.fullAccess,
    htmlPages: !!permissions.htmlPages && !base.htmlPages
  }
  const hasAdded = added.network.length || added.events.length || added.libraryItems || added.users || added.fullAccess || added.htmlPages
  return hasAdded ? added : null
}

/**
 * @param {PluginPermissions|null} a
 * @param {PluginPermissions|null} b
 * @returns {PluginPermissions|null} the permissions in a or b
 */
function mergePermissions(a, b) {
  if (!a) return b
  if (!b) return a
  const network = [...a.network]
  for (const host of b.network) {
    if (!network.some((n) => JSON.stringify(n) === JSON.stringify(host))) network.push(host)
  }
  return {
    network,
    events: [...new Set([...a.events, ...b.events])],
    libraryItems: a.libraryItems || b.libraryItems,
    users: a.users || b.users,
    fullAccess: a.fullAccess || b.fullAccess,
    htmlPages: !!(a.htmlPages || b.htmlPages)
  }
}

/**
 * @param {PluginPermissions} permissions
 * @returns {string} the permissions in a sentence, for messages and logs
 */
function describePermissions(permissions) {
  const parts = []
  if (permissions.fullAccess) parts.push('full access to the server')
  if (permissions.network.length) parts.push(`connect to ${permissions.network.map((host) => (typeof host === 'string' ? (host === '*' ? 'any host' : host) : `the host in the "${host.configField}" setting`)).join(', ')}`)
  if (permissions.events.length) parts.push(`server events ${permissions.events.join(', ')}`)
  if (permissions.libraryItems) parts.push('read library items')
  if (permissions.users) parts.push('look up users')
  if (permissions.htmlPages) parts.push('show pages with its own HTML and scripts')
  return parts.join('; ') || 'none'
}

/**
 * @param {*} value
 * @returns {boolean} whether value is a path of a file in a plugin's "ui" folder, relative to it
 */
function isUiFilePath(value) {
  return typeof value === 'string' && UI_FILE_REGEX.test(value)
}

/**
 * @param {*} pages
 * @param {string[]} errors
 * @returns {PluginPage[]}
 */
function validatePages(pages, errors) {
  return validateNamedList(pages, 'pages', MAX_PAGES, errors, (page, path) => {
    if (!isNonEmptyString(page.label)) {
      errors.push(`"${path}.label" is required`)
    }
    const access = page.access === undefined || page.access === null ? 'admin' : page.access
    if (!PAGE_ACCESS.includes(access)) {
      errors.push(`"${path}.access" must be one of ${PAGE_ACCESS.join(', ')}`)
    }
    let icon = null
    if (page.icon !== undefined && page.icon !== null) {
      if (typeof page.icon !== 'string' || !ICON_REGEX.test(page.icon)) errors.push(`"${path}.icon" must be the name of a Material Symbols icon, like "bar_chart"`)
      else icon = page.icon
    }
    let html = null
    if (page.html !== undefined && page.html !== null) {
      if (!isUiFilePath(page.html) || !/\.html?$/i.test(page.html)) errors.push(`"${path}.html" must be the path of an .html file in the plugin's "${PLUGIN_UI_FOLDER}" folder, like "reports.html"`)
      else html = page.html
    }
    /** @type {PluginPage} */
    const normalized = { name: page.name, label: page.label, icon, access, html }
    copyTranslationKeys(page, normalized, ['labelKey'], path, errors)
    return normalized
  })
}

/**
 * @param {*} localization
 * @param {string[]} errors
 * @returns {Object<string, Object<string, string>>|null}
 */
function validateLocalization(localization, errors) {
  if (localization === undefined || localization === null) return null
  if (!isPlainObject(localization)) {
    errors.push('"localization" must be an object of language codes')
    return null
  }
  if (JSON.stringify(localization).length > LOCALIZATION_MAX_LENGTH) {
    errors.push(`"localization" can be at most ${LOCALIZATION_MAX_LENGTH} characters of JSON`)
    return null
  }

  /** @type {Object<string, Object<string, string>>} */
  const normalized = {}
  for (const [code, strings] of Object.entries(localization)) {
    const languageCode = code.toLowerCase()
    if (!LANGUAGE_CODE_REGEX.test(languageCode)) {
      errors.push(`"localization" has an invalid language code "${code}", e.g. "de" or "en-us"`)
      continue
    }
    if (!isPlainObject(strings)) {
      errors.push(`"localization.${code}" must be an object of strings`)
      continue
    }
    const entries = Object.entries(strings)
    const badKey = entries.find(([key, value]) => !TRANSLATION_KEY_REGEX.test(key) || typeof value !== 'string')
    if (badKey) {
      errors.push(`"localization.${code}.${badKey[0]}" must be a string with a key that starts with a letter and contains only letters, numbers, ".", "_" or "-"`)
      continue
    }
    normalized[languageCode] = { ...(normalized[languageCode] || {}), ...Object.fromEntries(entries) }
  }
  return normalized
}

/**
 * Validate and normalize a parsed manifest.json
 *
 * @param {*} manifest
 * @returns {{ manifest: PluginManifest|null, errors: string[] }}
 */
function validatePluginManifest(manifest) {
  /** @type {string[]} */
  const errors = []
  if (!isPlainObject(manifest)) {
    return { manifest: null, errors: ['manifest must be a JSON object'] }
  }

  if (typeof manifest.id !== 'string' || !PLUGIN_ID_REGEX.test(manifest.id)) {
    errors.push('"id" must be a UUID')
  }
  if (!isNonEmptyString(manifest.name)) {
    errors.push('"name" is required')
  }
  if (typeof manifest.version !== 'string' || !semver.valid(manifest.version)) {
    errors.push('"version" must be a valid semver version (e.g. 1.0.0)')
  }

  let requiredServerVersion = null
  if (manifest.requiredServerVersion !== undefined && manifest.requiredServerVersion !== null) {
    if (typeof manifest.requiredServerVersion !== 'string' || !semver.validRange(manifest.requiredServerVersion)) {
      errors.push('"requiredServerVersion" must be a valid semver range (e.g. >=2.39.0)')
    } else {
      requiredServerVersion = manifest.requiredServerVersion
    }
  }

  let apiVersion = 0
  if (manifest.apiVersion !== undefined && manifest.apiVersion !== null) {
    if (!SUPPORTED_API_VERSIONS.includes(manifest.apiVersion)) {
      errors.push(`"apiVersion" ${JSON.stringify(manifest.apiVersion)} is not supported by this server, which supports ${SUPPORTED_API_VERSIONS.join(', ')}`)
    } else {
      apiVersion = manifest.apiVersion
    }
  }

  // These hand plain data to the plugin, so they need the stable API
  if (apiVersion < 1) {
    for (const key of ['jobs', 'routes', 'metadataProviders', 'userConfig', 'pages']) {
      if (manifest[key] !== undefined && manifest[key] !== null) errors.push(`"${key}" needs "apiVersion": 1`)
    }
  }

  const config = validateConfigDefinition(manifest.config, 'config', errors, { allowUserFields: true })

  /** @type {PluginManifest} */
  const normalized = {
    id: typeof manifest.id === 'string' ? manifest.id.toLowerCase() : manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: optionalString(manifest.description, 'description', errors),
    owner: optionalString(manifest.owner, 'owner', errors),
    repositoryUrl: optionalUrl(manifest.repositoryUrl, 'repositoryUrl', errors),
    documentationUrl: optionalUrl(manifest.documentationUrl, 'documentationUrl', errors),
    requiredServerVersion,
    apiVersion,
    localization: validateLocalization(manifest.localization, errors),
    config,
    // Users see this form on their account page, so it has no user pickers
    userConfig: apiVersion >= 1 ? validateConfigDefinition(manifest.userConfig, 'userConfig', errors, { allowUserFields: false, requireFields: true }) : null,
    extensions: validateExtensions(manifest.extensions, apiVersion, errors),
    jobs: apiVersion >= 1 ? validateJobs(manifest.jobs, errors) : [],
    routes: apiVersion >= 1 ? validateRoutes(manifest.routes, errors) : [],
    metadataProviders: apiVersion >= 1 ? validateMetadataProviders(manifest.metadataProviders, errors) : [],
    pages: apiVersion >= 1 ? validatePages(manifest.pages, errors) : [],
    permissions: validatePermissions(manifest.permissions, apiVersion, errors, { configFormFields: config?.formFields || [] })
  }
  copyTranslationKeys(manifest, normalized, ['descriptionKey'], '', errors)
  normalized.pages.forEach((page, index) => {
    if (page.html && !normalized.permissions.htmlPages && !normalized.permissions.fullAccess) errors.push(`"pages[${index}].html" needs the "htmlPages" permission`)
  })

  return {
    manifest: errors.length ? null : normalized,
    errors
  }
}

/**
 * @param {PluginFormField[]} formFields
 * @returns {Object<string, *>}
 */
function getDefaultFormValues(formFields) {
  /** @type {Object<string, *>} */
  const values = {}
  for (const field of formFields || []) {
    if (field.type === 'section') continue
    if (field.default !== null && field.default !== undefined) {
      values[field.name] = structuredClone(field.default)
    }
  }
  return values
}

/**
 * Validate values submitted for a list of form fields.
 * Unknown keys are dropped and values are coerced to the field type where unambiguous.
 * Fields hidden by a showIf condition (their own, their section's or that of a field they depend on)
 * are not required, and an invalid value of a hidden field is cleared.
 *
 * With `storedValues` (saving settings), password fields are write-only: a missing or empty
 * value keeps the stored password and `null` clears it.
 *
 * Ids in library and user fields are only checked for their format. See PluginManager.checkFormEntityValues.
 *
 * @param {PluginFormField[]} formFields
 * @param {*} input
 * @param {Object} [options]
 * @param {Object<string, *>} [options.storedValues] the settings saved before
 * @returns {{ values: Object<string, *>, errors: string[], hiddenFields: string[] }} hiddenFields: names of the fields hidden by a showIf condition
 */
function validateFormValues(formFields, input, { storedValues = null } = {}) {
  /** @type {string[]} */
  const errors = []
  /** @type {Object<string, *>} */
  const values = {}
  /** @type {string[]} */
  const hiddenFields = []
  if (input !== undefined && input !== null && !isPlainObject(input)) {
    return { values, errors: ['form values must be an object'], hiddenFields }
  }
  const source = input || {}

  /** @type {Set<string>} */
  const shownNames = new Set()
  // A section with a showIf condition hides the fields in it, up to the next section
  let isSectionShown = true
  for (const field of formFields || []) {
    if (field.type === 'section') {
      isSectionShown = isConditionMet(field.showIf, values, shownNames)
      continue
    }
    let value = Object.prototype.hasOwnProperty.call(source, field.name) ? source[field.name] : undefined
    if (field.type === 'password' && storedValues && (value === undefined || value === '')) {
      const storedValue = isPlainObject(storedValues) ? storedValues[field.name] : undefined
      if (typeof storedValue === 'string' && storedValue) value = storedValue
    }

    const isShown = isSectionShown && isConditionMet(field.showIf, values, shownNames)
    if (isShown) shownNames.add(field.name)
    else hiddenFields.push(field.name)
    const result = checkFieldValue(field, value, isShown && field.required)
    if (result.error) {
      if (isShown) errors.push(result.error)
      else values[field.name] = getEmptyValue(field)
      continue
    }
    values[field.name] = result.value
  }

  return { values, errors, hiddenFields }
}

/**
 * Settings without the values of password fields, which the API never returns
 *
 * @param {PluginFormField[]} formFields
 * @param {Object<string, *>|null} config
 * @returns {{ config: Object<string, *>|null, secretsSet: string[] }} secretsSet: password fields that have a value
 */
function redactSecrets(formFields, config) {
  if (!isPlainObject(config)) return { config: config ?? null, secretsSet: [] }
  const redacted = { ...config }
  const secretsSet = []
  for (const field of formFields || []) {
    if (field.type !== 'password' || !(field.name in redacted)) continue
    if (typeof redacted[field.name] === 'string' && redacted[field.name]) secretsSet.push(field.name)
    delete redacted[field.name]
  }
  return { config: redacted, secretsSet }
}

module.exports = {
  FORM_FIELD_TYPES,
  DEFAULT_TEXT_MAX_LENGTH,
  TEXT_MAX_LENGTH_LIMIT,
  DEFAULT_MAX_ITEMS,
  MAX_ITEMS_LIMIT,
  EXTENSION_TARGETS,
  PANEL_EXTENSION_TARGETS,
  ACCOUNT_TYPES,
  ROUTE_METHODS,
  ROUTE_ACCESS,
  PAGE_ACCESS,
  PLUGIN_UI_FOLDER,
  isUiFilePath,
  LANGUAGE_CODE_REGEX,
  SUPPORTED_API_VERSIONS,
  validatePluginManifest,
  validatePermissions,
  getUnapprovedPermissions,
  mergePermissions,
  describePermissions,
  normalizeNetworkHost,
  validateFormFields,
  validateFormValues,
  getDefaultFormValues,
  redactSecrets,
  isMultiValueField
}
