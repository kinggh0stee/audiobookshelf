const semver = require('semver')

/**
 * Validation for plugin manifest.json files and for the form values
 * submitted through a plugin's config page or an extension prompt.
 *
 * Validated manifests are normalized: only known keys are kept and optional
 * keys are filled in, so the rest of the server (and the web client) can rely
 * on their shape.
 *
 * @see docs/plugins/README.md
 */

const PLUGIN_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY_REGEX = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

const FORM_FIELD_TYPES = ['text', 'textarea', 'password', 'number', 'checkbox', 'select']
const TEXT_FIELD_TYPES = ['text', 'textarea', 'password']
/** Text values can be at most this long unless the field sets maxLength */
const DEFAULT_TEXT_MAX_LENGTH = 10000
/** Highest maxLength a field can set */
const TEXT_MAX_LENGTH_LIMIT = 100000
const EXTENSION_TARGETS = ['item.detail.actions']
const ACCOUNT_TYPES = ['root', 'admin', 'user', 'guest']
/**
 * Plugin API versions this server can run. A manifest without "apiVersion" is version 0,
 * the API from discussion #3744, where hooks get server internals.
 */
const SUPPORTED_API_VERSIONS = [0, 1]

/**
 * @typedef PluginFormFieldOption
 * @property {string} value
 * @property {string} label
 *
 * @typedef PluginFormField
 * @property {string} name
 * @property {'text'|'textarea'|'password'|'number'|'checkbox'|'select'} type
 * @property {string} label
 * @property {string|null} description
 * @property {string|null} placeholder
 * @property {boolean} required
 * @property {*} default
 * @property {PluginFormFieldOption[]} [options] only for select
 * @property {number} [maxLength] only for text, textarea and password (defaults to DEFAULT_TEXT_MAX_LENGTH)
 *
 * @typedef PluginExtensionPrompt
 * @property {string|null} message
 * @property {PluginFormField[]} formFields
 *
 * @typedef PluginExtension
 * @property {string} name
 * @property {string} target
 * @property {string} label
 * @property {PluginExtensionPrompt|null} prompt
 * @property {string[]|null} restrictToAccountTypes
 *
 * @typedef PluginConfigDefinition
 * @property {string|null} description
 * @property {PluginFormField[]} formFields
 *
 * @typedef PluginManifest
 * @property {string} id
 * @property {string} name
 * @property {string} version
 * @property {string|null} description
 * @property {string|null} owner
 * @property {string|null} repositoryUrl
 * @property {string|null} documentationUrl
 * @property {string|null} requiredServerVersion
 * @property {number} apiVersion 0 when the manifest has none
 * @property {PluginConfigDefinition|null} config
 * @property {PluginExtension[]} extensions
 */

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
 * Check that a default value matches its form field type
 *
 * @param {PluginFormField} field
 * @param {*} value
 * @returns {boolean}
 */
function isValidValueForField(field, value) {
  switch (field.type) {
    case 'checkbox':
      return typeof value === 'boolean'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'select':
      return field.options.some((opt) => opt.value === value)
    default:
      return typeof value === 'string'
  }
}

/**
 * @param {*} formFields
 * @param {string} path
 * @param {string[]} errors
 * @returns {PluginFormField[]}
 */
function validateFormFields(formFields, path, errors) {
  if (formFields === undefined || formFields === null) return []
  if (!Array.isArray(formFields)) {
    errors.push(`"${path}" must be an array`)
    return []
  }

  const names = new Set()
  /** @type {PluginFormField[]} */
  const normalized = []
  formFields.forEach((field, index) => {
    const fieldPath = `${path}[${index}]`
    if (!isPlainObject(field)) {
      errors.push(`"${fieldPath}" must be an object`)
      return
    }

    const errorCount = errors.length
    if (typeof field.name !== 'string' || !KEY_REGEX.test(field.name)) {
      errors.push(`"${fieldPath}.name" must start with a letter and contain only letters, numbers, "_" or "-"`)
    } else if (names.has(field.name)) {
      errors.push(`"${fieldPath}.name" "${field.name}" is used more than once`)
    } else {
      names.add(field.name)
    }
    if (!FORM_FIELD_TYPES.includes(field.type)) {
      errors.push(`"${fieldPath}.type" must be one of ${FORM_FIELD_TYPES.join(', ')}`)
    }
    if (!isNonEmptyString(field.label)) {
      errors.push(`"${fieldPath}.label" is required`)
    }
    if (field.required !== undefined && typeof field.required !== 'boolean') {
      errors.push(`"${fieldPath}.required" must be a boolean`)
    }
    if (field.maxLength !== undefined && field.maxLength !== null) {
      if (!TEXT_FIELD_TYPES.includes(field.type)) {
        errors.push(`"${fieldPath}.maxLength" is only allowed for ${TEXT_FIELD_TYPES.join(', ')} fields`)
      } else if (!Number.isInteger(field.maxLength) || field.maxLength < 1 || field.maxLength > TEXT_MAX_LENGTH_LIMIT) {
        errors.push(`"${fieldPath}.maxLength" must be a whole number from 1 to ${TEXT_MAX_LENGTH_LIMIT}`)
      }
    }

    /** @type {PluginFormFieldOption[]} */
    let options = []
    if (field.type === 'select') {
      if (!Array.isArray(field.options) || !field.options.length) {
        errors.push(`"${fieldPath}.options" must be a non-empty array for select fields`)
      } else {
        field.options.forEach((opt, optIndex) => {
          if (typeof opt === 'string') {
            options.push({ value: opt, label: opt })
          } else if (isPlainObject(opt) && typeof opt.value === 'string' && isNonEmptyString(opt.label)) {
            options.push({ value: opt.value, label: opt.label })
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
    const normalizedField = {
      name: field.name,
      type: field.type,
      label: field.label,
      description,
      placeholder,
      required: !!field.required,
      default: null
    }
    if (field.type === 'select') normalizedField.options = options
    if (TEXT_FIELD_TYPES.includes(field.type)) normalizedField.maxLength = field.maxLength ?? DEFAULT_TEXT_MAX_LENGTH

    if (field.default !== undefined && field.default !== null) {
      if (!isValidValueForField(normalizedField, field.default)) {
        errors.push(`"${fieldPath}.default" does not match the field type "${field.type}"`)
        return
      }
      if (normalizedField.maxLength && field.default.length > normalizedField.maxLength) {
        errors.push(`"${fieldPath}.default" is longer than maxLength (${normalizedField.maxLength})`)
        return
      }
      normalizedField.default = field.default
    }

    normalized.push(normalizedField)
  })
  return normalized
}

/**
 * @param {*} extensions
 * @param {string[]} errors
 * @returns {PluginExtension[]}
 */
function validateExtensions(extensions, errors) {
  if (extensions === undefined || extensions === null) return []
  if (!Array.isArray(extensions)) {
    errors.push('"extensions" must be an array')
    return []
  }

  const names = new Set()
  /** @type {PluginExtension[]} */
  const normalized = []
  extensions.forEach((extension, index) => {
    const path = `extensions[${index}]`
    if (!isPlainObject(extension)) {
      errors.push(`"${path}" must be an object`)
      return
    }

    const errorCount = errors.length
    if (typeof extension.name !== 'string' || !KEY_REGEX.test(extension.name)) {
      errors.push(`"${path}.name" must start with a letter and contain only letters, numbers, "_" or "-"`)
    } else if (names.has(extension.name)) {
      errors.push(`"${path}.name" "${extension.name}" is used more than once`)
    } else {
      names.add(extension.name)
    }
    if (!EXTENSION_TARGETS.includes(extension.target)) {
      errors.push(`"${path}.target" must be one of ${EXTENSION_TARGETS.join(', ')}`)
    }
    if (!isNonEmptyString(extension.label)) {
      errors.push(`"${path}.label" is required`)
    }

    /** @type {PluginExtensionPrompt|null} */
    let prompt = null
    if (extension.prompt !== undefined && extension.prompt !== null) {
      if (!isPlainObject(extension.prompt)) {
        errors.push(`"${path}.prompt" must be an object`)
      } else {
        prompt = {
          message: optionalString(extension.prompt.message, `${path}.prompt.message`, errors),
          formFields: validateFormFields(extension.prompt.formFields, `${path}.prompt.formFields`, errors)
        }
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

    if (errors.length !== errorCount) return
    normalized.push({
      name: extension.name,
      target: extension.target,
      label: extension.label,
      prompt,
      restrictToAccountTypes
    })
  })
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
      errors.push('"requiredServerVersion" must be a valid semver range (e.g. >=2.40.0)')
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

  /** @type {PluginConfigDefinition|null} */
  let config = null
  if (manifest.config !== undefined && manifest.config !== null) {
    if (!isPlainObject(manifest.config)) {
      errors.push('"config" must be an object')
    } else {
      config = {
        description: optionalString(manifest.config.description, 'config.description', errors),
        formFields: validateFormFields(manifest.config.formFields, 'config.formFields', errors)
      }
    }
  }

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
    config,
    extensions: validateExtensions(manifest.extensions, errors)
  }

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
    if (field.default !== null && field.default !== undefined) {
      values[field.name] = field.default
    }
  }
  return values
}

/**
 * Validate values submitted for a list of form fields.
 * Unknown keys are dropped and values are coerced to the field type where unambiguous.
 *
 * With `storedValues` (saving plugin config), password fields are write-only: a missing or empty
 * value keeps the stored password and `null` clears it.
 *
 * @param {PluginFormField[]} formFields
 * @param {*} input
 * @param {Object} [options]
 * @param {Object<string, *>} [options.storedValues] the config saved before
 * @returns {{ values: Object<string, *>, errors: string[] }}
 */
function validateFormValues(formFields, input, { storedValues = null } = {}) {
  /** @type {string[]} */
  const errors = []
  /** @type {Object<string, *>} */
  const values = {}
  if (input !== undefined && input !== null && !isPlainObject(input)) {
    return { values, errors: ['form values must be an object'] }
  }
  const source = input || {}

  for (const field of formFields || []) {
    let value = Object.prototype.hasOwnProperty.call(source, field.name) ? source[field.name] : undefined
    if (field.type === 'password' && storedValues && (value === undefined || value === '')) {
      const storedValue = isPlainObject(storedValues) ? storedValues[field.name] : undefined
      if (typeof storedValue === 'string' && storedValue) value = storedValue
    }
    const isEmpty = value === undefined || value === null || value === ''

    if (field.type === 'checkbox') {
      if (isEmpty) value = false
      if (typeof value !== 'boolean') {
        errors.push(`"${field.label}" must be true or false`)
        continue
      }
      if (field.required && !value) {
        errors.push(`"${field.label}" is required`)
        continue
      }
      values[field.name] = value
      continue
    }

    if (isEmpty) {
      if (field.required) {
        errors.push(`"${field.label}" is required`)
        continue
      }
      values[field.name] = field.type === 'number' || field.type === 'select' ? null : ''
      continue
    }

    if (field.type === 'number') {
      const num = typeof value === 'string' ? Number(value.trim()) : value
      if (typeof num !== 'number' || !Number.isFinite(num)) {
        errors.push(`"${field.label}" must be a number`)
        continue
      }
      values[field.name] = num
    } else if (field.type === 'select') {
      if (!(field.options || []).some((opt) => opt.value === value)) {
        errors.push(`"${field.label}" must be one of ${(field.options || []).map((opt) => opt.value).join(', ')}`)
        continue
      }
      values[field.name] = value
    } else {
      if (typeof value !== 'string') {
        errors.push(`"${field.label}" must be a string`)
        continue
      }
      if (field.required && !value.trim()) {
        errors.push(`"${field.label}" is required`)
        continue
      }
      const maxLength = field.maxLength || DEFAULT_TEXT_MAX_LENGTH
      if (value.length > maxLength) {
        errors.push(`"${field.label}" must be at most ${maxLength} characters`)
        continue
      }
      values[field.name] = value
    }
  }

  return { values, errors }
}

/**
 * Config without the values of password fields, which the API never returns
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
  EXTENSION_TARGETS,
  ACCOUNT_TYPES,
  SUPPORTED_API_VERSIONS,
  validatePluginManifest,
  validateFormValues,
  getDefaultFormValues,
  redactSecrets
}
