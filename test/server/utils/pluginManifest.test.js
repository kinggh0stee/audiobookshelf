const { expect } = require('chai')
const { validatePluginManifest, validateFormValues, getDefaultFormValues, redactSecrets, validatePermissions, getUnapprovedPermissions, mergePermissions, describePermissions, normalizeNetworkHost, DEFAULT_TEXT_MAX_LENGTH, TEXT_MAX_LENGTH_LIMIT, DEFAULT_MAX_ITEMS } = require('../../../server/utils/pluginManifest')

const PLUGIN_ID = 'e6205690-916c-4add-9a2b-2548266996ef'

function baseManifest(overrides = {}) {
  return {
    id: PLUGIN_ID,
    name: 'Example Plugin',
    version: '1.0.0',
    ...overrides
  }
}

describe('pluginManifest', () => {
  describe('validatePluginManifest', () => {
    it('should accept a minimal manifest and fill in optional fields', () => {
      const { manifest, errors } = validatePluginManifest(baseManifest())
      expect(errors).to.deep.equal([])
      expect(manifest).to.deep.equal({
        id: PLUGIN_ID,
        name: 'Example Plugin',
        version: '1.0.0',
        description: null,
        owner: null,
        repositoryUrl: null,
        documentationUrl: null,
        requiredServerVersion: null,
        apiVersion: 0,
        localization: null,
        config: null,
        userConfig: null,
        extensions: [],
        jobs: [],
        routes: [],
        metadataProviders: [],
        pages: [],
        // Plugins written for API version 0 always have full access
        permissions: { network: [], events: [], libraryItems: false, users: false, fullAccess: true, htmlPages: false }
      })
    })

    it('should accept supported plugin API versions only', () => {
      expect(validatePluginManifest(baseManifest({ apiVersion: 1 })).manifest.apiVersion).to.equal(1)
      expect(validatePluginManifest(baseManifest({ apiVersion: 0 })).manifest.apiVersion).to.equal(0)
      for (const apiVersion of [2, '1', 1.5, -1]) {
        const { manifest, errors } = validatePluginManifest(baseManifest({ apiVersion }))
        expect(manifest).to.be.null
        expect(errors[0]).to.match(/"apiVersion" .* is not supported by this server, which supports 0, 1/)
      }
    })

    it('should reject non-object manifests', () => {
      expect(validatePluginManifest(null).errors).to.have.length(1)
      expect(validatePluginManifest([]).errors).to.have.length(1)
      expect(validatePluginManifest('manifest').manifest).to.be.null
    })

    it('should require id, name and version', () => {
      const { manifest, errors } = validatePluginManifest({})
      expect(manifest).to.be.null
      expect(errors).to.include('"id" must be a UUID')
      expect(errors).to.include('"name" is required')
      expect(errors.some((e) => e.startsWith('"version"'))).to.be.true
    })

    it('should reject invalid ids, versions and server version ranges', () => {
      expect(validatePluginManifest(baseManifest({ id: 'my-plugin' })).errors).to.include('"id" must be a UUID')
      expect(validatePluginManifest(baseManifest({ version: '1.0' })).manifest).to.be.null
      expect(validatePluginManifest(baseManifest({ requiredServerVersion: 'not a range' })).manifest).to.be.null
      expect(validatePluginManifest(baseManifest({ requiredServerVersion: '>=2.40.0' })).manifest.requiredServerVersion).to.equal('>=2.40.0')
    })

    it('should lowercase the id', () => {
      const { manifest } = validatePluginManifest(baseManifest({ id: PLUGIN_ID.toUpperCase() }))
      expect(manifest.id).to.equal(PLUGIN_ID)
    })

    it('should only allow http(s) urls', () => {
      expect(validatePluginManifest(baseManifest({ repositoryUrl: 'javascript:alert(1)' })).errors).to.include('"repositoryUrl" must be an http(s) url')
      expect(validatePluginManifest(baseManifest({ documentationUrl: 'https://example.com/docs' })).manifest.documentationUrl).to.equal('https://example.com/docs')
    })

    it('should drop unknown keys', () => {
      const { manifest } = validatePluginManifest(baseManifest({ somethingElse: true }))
      expect(manifest).to.not.have.property('somethingElse')
    })

    it('should keep the owner and require it to be a string', () => {
      expect(validatePluginManifest(baseManifest({ owner: 'someone' })).manifest.owner).to.equal('someone')
      const { manifest, errors } = validatePluginManifest(baseManifest({ owner: 5 }))
      expect(manifest).to.be.null
      expect(errors).to.deep.equal(['"owner" must be a string'])
    })

    it('should validate and normalize config form fields', () => {
      const { manifest, errors } = validatePluginManifest(
        baseManifest({
          config: {
            description: 'Settings',
            formFields: [
              { name: 'requestAddress', type: 'text', label: 'Request address', required: true, extra: 'dropped' },
              { name: 'enable', type: 'checkbox', label: 'Enable', default: false },
              { name: 'mode', type: 'select', label: 'Mode', options: ['fast', { value: 'slow', label: 'Slow mode' }], default: 'fast' }
            ]
          }
        })
      )
      expect(errors).to.deep.equal([])
      expect(manifest.config.description).to.equal('Settings')
      expect(manifest.config.formFields).to.deep.equal([
        { name: 'requestAddress', type: 'text', label: 'Request address', description: null, placeholder: null, required: true, default: null, maxLength: DEFAULT_TEXT_MAX_LENGTH },
        { name: 'enable', type: 'checkbox', label: 'Enable', description: null, placeholder: null, required: false, default: false },
        {
          name: 'mode',
          type: 'select',
          label: 'Mode',
          description: null,
          placeholder: null,
          required: false,
          default: 'fast',
          options: [
            { value: 'fast', label: 'fast' },
            { value: 'slow', label: 'Slow mode' }
          ]
        }
      ])
    })

    it('should reject invalid form fields', () => {
      const invalidFields = [
        [{ name: '1abc', type: 'text', label: 'A' }],
        [{ name: 'a', type: 'color', label: 'A' }],
        [{ name: 'a', type: 'text' }],
        [{ name: 'a', type: 'select', label: 'A' }],
        [{ name: 'a', type: 'checkbox', label: 'A', default: 'yes' }],
        [{ name: 'a', type: 'select', label: 'A', options: ['x'], default: 'y' }],
        [{ name: 'a', type: 'number', label: 'A', maxLength: 5 }],
        [{ name: 'a', type: 'text', label: 'A', maxLength: 0 }],
        [{ name: 'a', type: 'text', label: 'A', maxLength: 1.5 }],
        [{ name: 'a', type: 'text', label: 'A', maxLength: '10' }],
        [{ name: 'a', type: 'text', label: 'A', maxLength: TEXT_MAX_LENGTH_LIMIT + 1 }],
        [{ name: 'a', type: 'text', label: 'A', maxLength: 3, default: 'abcd' }],
        [
          { name: 'a', type: 'text', label: 'A' },
          { name: 'a', type: 'text', label: 'B' }
        ]
      ]
      for (const formFields of invalidFields) {
        const { manifest, errors } = validatePluginManifest(baseManifest({ config: { formFields } }))
        expect(manifest, JSON.stringify(formFields)).to.be.null
        expect(errors).to.have.length.greaterThan(0)
      }
    })

    it('should keep a valid maxLength on text fields', () => {
      const formFields = [
        { name: 'a', type: 'textarea', label: 'A', maxLength: TEXT_MAX_LENGTH_LIMIT },
        { name: 'b', type: 'password', label: 'B', maxLength: 3, default: 'abc' }
      ]
      const { manifest, errors } = validatePluginManifest(baseManifest({ config: { formFields } }))
      expect(errors).to.deep.equal([])
      expect(manifest.config.formFields.map((field) => [field.name, field.maxLength, field.default])).to.deep.equal([
        ['a', TEXT_MAX_LENGTH_LIMIT, null],
        ['b', 3, 'abc']
      ])
    })

    it('should validate extensions', () => {
      const { manifest, errors } = validatePluginManifest(
        baseManifest({
          extensions: [
            {
              name: 'reportItem',
              target: 'item.detail.actions',
              label: 'Report for review',
              prompt: { message: 'Report this item?', formFields: [{ name: 'reason', type: 'textarea', label: 'Reason' }] },
              restrictToAccountTypes: ['admin', 'root', 'admin']
            },
            { name: 'quickAction', target: 'item.detail.actions', label: 'Quick action' }
          ]
        })
      )
      expect(errors).to.deep.equal([])
      expect(manifest.extensions).to.have.length(2)
      expect(manifest.extensions[0].restrictToAccountTypes).to.deep.equal(['admin', 'root'])
      expect(manifest.extensions[0].prompt.formFields[0].name).to.equal('reason')
      expect(manifest.extensions[1].prompt).to.be.null
      expect(manifest.extensions[1].restrictToAccountTypes).to.be.null
    })

    it('should reject invalid extensions', () => {
      const invalidExtensions = [
        { name: 'a', target: 'nowhere', label: 'A' },
        { name: 'a', target: 'item.detail.actions' },
        { name: 'a', target: 'item.detail.actions', label: 'A', prompt: {} },
        { name: 'a', target: 'item.detail.actions', label: 'A', restrictToAccountTypes: [] },
        { name: 'a', target: 'item.detail.actions', label: 'A', restrictToAccountTypes: ['superuser'] }
      ]
      for (const extension of invalidExtensions) {
        const { manifest } = validatePluginManifest(baseManifest({ extensions: [extension] }))
        expect(manifest, JSON.stringify(extension)).to.be.null
      }
    })
  })

  describe('validateFormValues', () => {
    const { manifest } = validatePluginManifest(
      baseManifest({
        config: {
          formFields: [
            { name: 'address', type: 'text', label: 'Address', required: true },
            { name: 'note', type: 'textarea', label: 'Note' },
            { name: 'count', type: 'number', label: 'Count' },
            { name: 'enable', type: 'checkbox', label: 'Enable' },
            { name: 'mode', type: 'select', label: 'Mode', options: ['fast', 'slow'] }
          ]
        }
      })
    )
    const formFields = manifest.config.formFields

    it('should accept and coerce valid values and drop unknown keys', () => {
      const { values, errors } = validateFormValues(formFields, { address: 'https://example.com', count: '5', enable: true, mode: 'slow', unknown: 'x' })
      expect(errors).to.deep.equal([])
      expect(values).to.deep.equal({ address: 'https://example.com', note: '', count: 5, enable: true, mode: 'slow' })
    })

    it('should report missing required values and invalid types', () => {
      const { errors } = validateFormValues(formFields, { address: '  ', count: 'abc', enable: 'yes', mode: 'medium' })
      expect(errors).to.have.length(4)
    })

    it('should reject non-object input', () => {
      expect(validateFormValues(formFields, 'bad').errors).to.have.length(1)
    })

    it('should use empty values when not required', () => {
      const { values, errors } = validateFormValues(formFields, { address: 'a' })
      expect(errors).to.deep.equal([])
      expect(values).to.deep.equal({ address: 'a', note: '', count: null, enable: false, mode: null })
    })

    it('should reject text longer than the field maxLength', () => {
      const longest = 'x'.repeat(DEFAULT_TEXT_MAX_LENGTH)
      expect(validateFormValues(formFields, { address: 'a', note: longest }).errors).to.deep.equal([])
      expect(validateFormValues(formFields, { address: 'a', note: `${longest}x` }).errors).to.deep.equal([`"Note" must be at most ${DEFAULT_TEXT_MAX_LENGTH} characters`])

      const { manifest: shortManifest } = validatePluginManifest(baseManifest({ config: { formFields: [{ name: 'code', type: 'text', label: 'Code', maxLength: 4 }] } }))
      const shortFields = shortManifest.config.formFields
      expect(validateFormValues(shortFields, { code: 'abcd' }).values).to.deep.equal({ code: 'abcd' })
      expect(validateFormValues(shortFields, { code: 'abcde' }).errors).to.deep.equal(['"Code" must be at most 4 characters'])
    })
  })

  describe('password fields', () => {
    const { manifest } = validatePluginManifest(
      baseManifest({
        config: {
          formFields: [
            { name: 'user', type: 'text', label: 'User' },
            { name: 'apiKey', type: 'password', label: 'API key', required: true },
            { name: 'token', type: 'password', label: 'Token' }
          ]
        }
      })
    )
    const formFields = manifest.config.formFields

    it('should keep stored passwords when the value is missing or empty and clear them with null', () => {
      const storedValues = { user: 'old', apiKey: 'secret', token: 'tok' }
      expect(validateFormValues(formFields, { user: 'new' }, { storedValues }).values).to.deep.equal({ user: 'new', apiKey: 'secret', token: 'tok' })
      expect(validateFormValues(formFields, { user: 'new', apiKey: '', token: null }, { storedValues }).values).to.deep.equal({ user: 'new', apiKey: 'secret', token: '' })
      expect(validateFormValues(formFields, { apiKey: 'changed' }, { storedValues }).values.apiKey).to.equal('changed')
      expect(validateFormValues(formFields, { apiKey: null }, { storedValues }).errors).to.deep.equal(['"API key" is required'])
    })

    it('should not use stored values without storedValues', () => {
      expect(validateFormValues(formFields, { user: 'a' }).errors).to.deep.equal(['"API key" is required'])
    })

    it('redactSecrets should leave out password values and list the ones that are set', () => {
      expect(redactSecrets(formFields, { user: 'a', apiKey: 'secret', token: '', extra: 1 })).to.deep.equal({ config: { user: 'a', extra: 1 }, secretsSet: ['apiKey'] })
      expect(redactSecrets(formFields, null)).to.deep.equal({ config: null, secretsSet: [] })
    })
  })

  describe('getDefaultFormValues', () => {
    it('should return defaults keyed by field name', () => {
      const { manifest } = validatePluginManifest(
        baseManifest({
          config: {
            formFields: [
              { name: 'enable', type: 'checkbox', label: 'Enable', default: true },
              { name: 'address', type: 'text', label: 'Address' }
            ]
          }
        })
      )
      expect(getDefaultFormValues(manifest.config.formFields)).to.deep.equal({ enable: true })
      expect(getDefaultFormValues(undefined)).to.deep.equal({})
    })
  })
  describe('plugin API 1 sections', () => {
    /**
     * @param {Object} overrides
     * @returns {{ manifest: Object|null, errors: string[] }}
     */
    const validateV1 = (overrides) => validatePluginManifest(baseManifest({ apiVersion: 1, ...overrides }))

    /**
     * @param {Object[]} formFields
     * @param {string} [key]
     * @returns {string[]}
     */
    const fieldErrors = (formFields, key = 'config') => validateV1({ [key]: { formFields } }).errors

    it('should need apiVersion 1 for jobs, routes, metadata providers, user settings and the new extension targets', () => {
      const { manifest, errors } = validatePluginManifest(
        baseManifest({
          jobs: [{ name: 'sync', label: 'Sync', schedule: '0 3 * * *' }],
          routes: [{ method: 'GET', path: '/status' }],
          metadataProviders: [{ name: 'catalog', label: 'Catalog' }],
          userConfig: { formFields: [{ name: 'token', type: 'password', label: 'Token' }] },
          extensions: [{ name: 'cardAction', target: 'item.card.actions', label: 'Card action' }]
        })
      )
      expect(manifest).to.be.null
      expect(errors).to.deep.equal(['"jobs" needs "apiVersion": 1', '"routes" needs "apiVersion": 1', '"metadataProviders" needs "apiVersion": 1', '"userConfig" needs "apiVersion": 1', '"extensions[0].target" "item.card.actions" needs "apiVersion": 1'])
    })

    it('should accept every extension target with apiVersion 1 and refuse prompts on panels', () => {
      const targets = ['item.detail.actions', 'item.card.actions', 'item.detail.panel', 'episode.actions', 'library.toolbar.actions', 'series.actions', 'author.actions']
      const { manifest, errors } = validateV1({ extensions: targets.map((target, index) => ({ name: `ext${index}`, target, label: target })) })
      expect(errors).to.deep.equal([])
      expect(manifest.extensions.map((extension) => extension.target)).to.deep.equal(targets)

      expect(validateV1({ extensions: [{ name: 'panel', target: 'item.detail.panel', label: 'Panel', prompt: { message: 'Hi' } }] }).errors).to.deep.equal(['"extensions[0].prompt" is not allowed for "item.detail.panel"'])
    })

    it('should keep translation keys and lowercase the language codes of localization', () => {
      const { manifest, errors } = validatePluginManifest(
        baseManifest({
          descriptionKey: 'PluginDescription',
          localization: { DE: { PluginDescription: 'Beschreibung', LabelMode: 'Modus' }, 'pt-br': { LabelMode: 'Modo' } },
          config: {
            descriptionKey: 'ConfigDescription',
            formFields: [{ name: 'mode', type: 'select', label: 'Mode', labelKey: 'LabelMode', descriptionKey: 'LabelModeHelp', placeholderKey: 'LabelPick', options: [{ value: 'a', label: 'A', labelKey: 'OptionA' }] }]
          },
          extensions: [{ name: 'act', target: 'item.detail.actions', label: 'Act', labelKey: 'LabelAct', prompt: { message: 'Sure?', messageKey: 'PromptSure' } }]
        })
      )
      expect(errors).to.deep.equal([])
      expect(manifest.descriptionKey).to.equal('PluginDescription')
      expect(manifest.localization).to.deep.equal({ de: { PluginDescription: 'Beschreibung', LabelMode: 'Modus' }, 'pt-br': { LabelMode: 'Modo' } })
      expect(manifest.config.descriptionKey).to.equal('ConfigDescription')
      const field = manifest.config.formFields[0]
      expect([field.labelKey, field.descriptionKey, field.placeholderKey, field.options[0].labelKey]).to.deep.equal(['LabelMode', 'LabelModeHelp', 'LabelPick', 'OptionA'])
      expect(manifest.extensions[0].labelKey).to.equal('LabelAct')
      expect(manifest.extensions[0].prompt.messageKey).to.equal('PromptSure')
      // Keys that are not set are left out
      expect(validatePluginManifest(baseManifest()).manifest).to.not.have.property('descriptionKey')
    })

    it('should reject invalid translation keys and localization', () => {
      expect(validatePluginManifest(baseManifest({ descriptionKey: '1bad' })).errors).to.deep.equal(['"descriptionKey" must start with a letter and contain only letters, numbers, ".", "_" or "-"'])
      expect(validatePluginManifest(baseManifest({ extensions: [{ name: 'a', target: 'item.detail.actions', label: 'A', labelKey: 'bad key' }] })).errors[0]).to.match(/^"extensions\[0\]\.labelKey" must start with a letter/)
      const invalidLocalizations = [['de'], { 'not a code': {} }, { de: 'text' }, { de: { Key: 5 } }, { de: { __proto__x: 'x' } }, { de: { Big: 'x'.repeat(300 * 1024) } }]
      for (const localization of invalidLocalizations) {
        expect(validatePluginManifest(baseManifest({ localization })).manifest, JSON.stringify(localization).slice(0, 80)).to.be.null
      }
    })

    it('should validate sections and showIf conditions', () => {
      const { manifest, errors } = validateV1({
        config: {
          formFields: [
            { type: 'section', label: 'Connection', description: 'Where to send things', labelKey: 'SectionConnection' },
            { name: 'service', type: 'select', label: 'Service', options: ['webhook', 'email'], default: 'webhook' },
            { name: 'url', type: 'text', label: 'URL', showIf: { field: 'service', equals: 'webhook' } },
            { type: 'section', label: 'Email', showIf: { field: 'service', equals: ['email'] } },
            { name: 'address', type: 'text', label: 'Address' }
          ]
        }
      })
      expect(errors).to.deep.equal([])
      expect(manifest.config.formFields[0]).to.deep.equal({ type: 'section', label: 'Connection', description: 'Where to send things', labelKey: 'SectionConnection' })
      expect(manifest.config.formFields[2].showIf).to.deep.equal({ field: 'service', equals: ['webhook'] })
      expect(manifest.config.formFields[3].showIf).to.deep.equal({ field: 'service', equals: ['email'] })

      const invalidConditions = [
        [
          { name: 'a', type: 'text', label: 'A', showIf: { field: 'b', equals: 'x' } },
          { name: 'b', type: 'text', label: 'B' }
        ],
        [{ name: 'a', type: 'text', label: 'A', showIf: { field: 'a', equals: 'x' } }],
        [
          { name: 'a', type: 'password', label: 'A' },
          { name: 'b', type: 'text', label: 'B', showIf: { field: 'a', equals: 'x' } }
        ],
        [
          { name: 'a', type: 'text', label: 'A' },
          { name: 'b', type: 'text', label: 'B', showIf: { field: 'a' } }
        ],
        [
          { name: 'a', type: 'text', label: 'A' },
          { name: 'b', type: 'text', label: 'B', showIf: { field: 'a', equals: [{}] } }
        ],
        [
          { name: 'a', type: 'text', label: 'A' },
          { name: 'b', type: 'text', label: 'B', showIf: 'a' }
        ],
        [{ type: 'section' }]
      ]
      for (const formFields of invalidConditions) {
        expect(fieldErrors(formFields), JSON.stringify(formFields)).to.have.length.greaterThan(0)
      }
    })

    it('should validate field rules', () => {
      const { manifest, errors } = validateV1({
        config: {
          formFields: [
            { name: 'port', type: 'number', label: 'Port', min: 1, max: 65535, default: 8080 },
            { name: 'code', type: 'text', label: 'Code', minLength: 2, maxLength: 8, pattern: '[A-Z]+' },
            { name: 'formats', type: 'select', label: 'Formats', options: ['mp3', 'm4b'], multiple: true, maxItems: 2, default: ['m4b'] },
            { name: 'tags', type: 'tags', label: 'Tags', default: ['a', 'b'] }
          ]
        }
      })
      expect(errors).to.deep.equal([])
      const [port, code, formats, tags] = manifest.config.formFields
      expect([port.min, port.max, port.default]).to.deep.equal([1, 65535, 8080])
      expect([code.minLength, code.maxLength, code.pattern]).to.deep.equal([2, 8, '[A-Z]+'])
      expect([formats.multiple, formats.maxItems, formats.default]).to.deep.equal([true, 2, ['m4b']])
      expect(tags.default).to.deep.equal(['a', 'b'])

      const invalidFields = [
        { name: 'a', type: 'number', label: 'A', min: 5, max: 1 },
        { name: 'a', type: 'number', label: 'A', min: '1' },
        { name: 'a', type: 'number', label: 'A', min: 5, default: 1 },
        { name: 'a', type: 'text', label: 'A', min: 1 },
        { name: 'a', type: 'text', label: 'A', minLength: 5, maxLength: 4 },
        { name: 'a', type: 'number', label: 'A', minLength: 1 },
        { name: 'a', type: 'text', label: 'A', pattern: '(' },
        { name: 'a', type: 'text', label: 'A', pattern: '[a-z]+', default: 'ABC' },
        { name: 'a', type: 'checkbox', label: 'A', multiple: true },
        { name: 'a', type: 'select', label: 'A', options: ['x'], multiple: 'yes' },
        { name: 'a', type: 'select', label: 'A', options: ['x'], maxItems: 2 },
        { name: 'a', type: 'tags', label: 'A', maxItems: 0 },
        { name: 'a', type: 'select', label: 'A', options: ['x'], multiple: true, default: 'x' },
        { name: 'a', type: 'tags', label: 'A', default: [1] },
        { name: 'a', type: 'library', label: 'A', default: 'lib' }
      ]
      for (const field of invalidFields) {
        expect(fieldErrors([field]), JSON.stringify(field)).to.have.length.greaterThan(0)
      }
    })

    it('should only allow user pickers in the settings for admins', () => {
      const userField = { name: 'notify', type: 'user', label: 'Notify', multiple: true }
      expect(fieldErrors([userField])).to.deep.equal([])
      expect(fieldErrors([userField], 'userConfig')).to.deep.equal(['"userConfig.formFields[0].type" "user" is only allowed in "config", the settings for admins'])
      const { errors } = validateV1({ extensions: [{ name: 'a', target: 'item.detail.actions', label: 'A', prompt: { formFields: [userField] } }] })
      expect(errors).to.deep.equal(['"extensions[0].prompt.formFields[0].type" "user" is only allowed in "config", the settings for admins'])
      expect(fieldErrors([{ name: 'library', type: 'library', label: 'Library' }], 'userConfig')).to.deep.equal([])
    })

    it('should need at least one field in userConfig', () => {
      expect(validateV1({ userConfig: { formFields: [] } }).errors).to.deep.equal(['"userConfig.formFields" must have at least one field'])
      expect(validateV1({ userConfig: { formFields: [{ type: 'section', label: 'Only a heading' }] } }).errors).to.deep.equal(['"userConfig.formFields" must have at least one field'])
      expect(validateV1({ userConfig: { description: 'Your account', formFields: [{ name: 'token', type: 'password', label: 'Token' }] } }).manifest.userConfig.description).to.equal('Your account')
    })

    it('should validate jobs', () => {
      const { manifest, errors } = validateV1({ jobs: [{ name: 'sync', label: 'Sync progress', labelKey: 'JobSync', description: 'Sends progress', schedule: '  */15   * * * * ' }] })
      expect(errors).to.deep.equal([])
      expect(manifest.jobs).to.deep.equal([{ name: 'sync', label: 'Sync progress', labelKey: 'JobSync', description: 'Sends progress', schedule: '*/15 * * * *' }])

      const invalidJobs = [
        [{ name: 'a', label: 'A', schedule: '* * * * * *' }],
        [{ name: 'a', label: 'A', schedule: '61 * * * *' }],
        [{ name: 'a', label: 'A', schedule: '@daily' }],
        [{ name: 'a', label: 'A' }],
        [{ name: 'a', schedule: '0 3 * * *' }],
        [{ label: 'A', schedule: '0 3 * * *' }],
        [
          { name: 'a', label: 'A', schedule: '0 3 * * *' },
          { name: 'a', label: 'B', schedule: '0 4 * * *' }
        ],
        Array.from({ length: 21 }, (_, index) => ({ name: `job${index}`, label: 'Job', schedule: '0 3 * * *' })),
        { name: 'a' }
      ]
      for (const jobs of invalidJobs) {
        expect(validateV1({ jobs }).manifest, JSON.stringify(jobs).slice(0, 80)).to.be.null
      }
    })

    it('should validate routes', () => {
      const { manifest, errors } = validateV1({
        routes: [
          { method: 'post', path: '/webhooks/n8n', access: 'user' },
          { method: 'GET', path: '/items/latest' },
          { method: 'GET', path: '/items/:itemId/notes/:noteId', access: 'root' },
          { method: 'DELETE', path: '/' }
        ]
      })
      expect(errors).to.deep.equal([])
      expect(manifest.routes).to.deep.equal([
        { method: 'POST', path: '/webhooks/n8n', access: 'user' },
        { method: 'GET', path: '/items/latest', access: 'admin' },
        { method: 'GET', path: '/items/:itemId/notes/:noteId', access: 'root' },
        { method: 'DELETE', path: '/', access: 'admin' }
      ])

      const invalidRoutes = [
        [{ method: 'GET', path: 'status' }],
        [{ method: 'GET', path: '/status/' }],
        [{ method: 'GET', path: '//status' }],
        [{ method: 'GET', path: '/a/../b' }],
        [{ method: 'GET', path: '/a/./b' }],
        [{ method: 'GET', path: '/status?x=1' }],
        [{ method: 'GET', path: '/items/:id/:id' }],
        [{ method: 'GET', path: '/items/:1d' }],
        [{ method: 'HEAD', path: '/status' }],
        [{ method: 'GET', path: '/status', access: 'guest' }],
        [
          { method: 'GET', path: '/items/:id' },
          { method: 'get', path: '/items/:itemId' }
        ],
        Array.from({ length: 51 }, (_, index) => ({ method: 'GET', path: `/r${index}` }))
      ]
      for (const routes of invalidRoutes) {
        expect(validateV1({ routes }).manifest, JSON.stringify(routes).slice(0, 80)).to.be.null
      }
      // A route that an earlier one hides would be called with the access of the earlier one
      expect(
        validateV1({
          routes: [
            { method: 'GET', path: '/items/:id', access: 'user' },
            { method: 'GET', path: '/items/export', access: 'root' }
          ]
        }).errors
      ).to.deep.equal(['"routes[1]" is never used, because "/items/:id" before it matches the same requests. Put "/items/export" first.'])
      // Neither hides the other: "/a/b" matches the first, "/c/b" the second
      expect(
        validateV1({
          routes: [
            { method: 'GET', path: '/a/:id' },
            { method: 'GET', path: '/:id/b' },
            { method: 'GET', path: '/:id' },
            { method: 'GET', path: '/' }
          ]
        }).errors
      ).to.deep.equal([])
      // The same path with another method is a different route
      expect(
        validateV1({
          routes: [
            { method: 'GET', path: '/items/:id' },
            { method: 'POST', path: '/items/:id' }
          ]
        }).errors
      ).to.deep.equal([])
    })

    it('should validate metadata providers', () => {
      const { manifest, errors } = validateV1({ metadataProviders: [{ name: 'catalog', label: 'Local catalog' }] })
      expect(errors).to.deep.equal([])
      expect(manifest.metadataProviders).to.deep.equal([{ name: 'catalog', label: 'Local catalog', mediaType: 'book' }])
      expect(validateV1({ metadataProviders: [{ name: 'catalog', label: 'Catalog', mediaType: 'podcast' }] }).errors).to.deep.equal(['"metadataProviders[0].mediaType" must be one of book'])
      expect(validateV1({ metadataProviders: [{ name: 'catalog' }] }).errors).to.deep.equal(['"metadataProviders[0].label" is required'])
    })
  })

  describe('permissions', () => {
    const none = { network: [], events: [], libraryItems: false, users: false, fullAccess: false, htmlPages: false }
    const v1 = (overrides = {}) => baseManifest({ apiVersion: 1, ...overrides })

    it('should give plugins for API version 0 full access, without "permissions"', () => {
      expect(validatePluginManifest(baseManifest()).manifest.permissions).to.deep.equal({ ...none, fullAccess: true })
      expect(validatePluginManifest(baseManifest({ permissions: { users: true } })).errors).to.deep.equal(['"permissions" needs "apiVersion": 1'])
      expect(validatePluginManifest(baseManifest({ pages: [] })).errors).to.deep.equal(['"pages" needs "apiVersion": 1'])
    })

    it('should give plugins for API version 1 no permissions unless they ask', () => {
      expect(validatePluginManifest(v1()).manifest.permissions).to.deep.equal(none)
      expect(validatePluginManifest(v1({ permissions: { libraryItems: true, users: false, fullAccess: true, events: ['user.login', 'user.login'] } })).manifest.permissions).to.deep.equal({ ...none, libraryItems: true, fullAccess: true, events: ['user.login'] })
    })

    it('should normalize network hosts and check config fields', () => {
      const config = {
        formFields: [
          { name: 'url', type: 'text', label: 'URL' },
          { name: 'token', type: 'password', label: 'Token' },
          { name: 'enabled', type: 'checkbox', label: 'On' }
        ]
      }
      const { manifest, errors } = validatePluginManifest(v1({ config, permissions: { network: ['API.example.com.', 'api.example.com', '*.cdn.example.com:443', '[::1]:8080', '192.168.1.2', '*', { configField: 'url' }, { configField: 'url' }, { configField: 'token' }] } }))
      expect(errors).to.deep.equal([])
      expect(manifest.permissions.network).to.deep.equal(['api.example.com', '*.cdn.example.com:443', '[::1]:8080', '192.168.1.2', '*', { configField: 'url' }, { configField: 'token' }])

      const bad = validatePluginManifest(v1({ config, permissions: { network: ['http://example.com', 'example.com:99999', 'exa mple.com', '', { configField: 'enabled' }, { configField: 'missing' }, { configField: 'url', extra: 1 }, 42] } }))
      expect(bad.manifest).to.be.null
      expect(bad.errors).to.have.length(8)
      expect(bad.errors[0]).to.match(/^"permissions\.network\[0\]" must be a host name or IP address/)
      expect(bad.errors[4]).to.equal('"permissions.network[4].configField" must be the name of a text or password field in "config"')
      expect(bad.errors[6]).to.equal('"permissions.network[6]" must be a host or { "configField": "name of a config field" }')

      expect(validatePluginManifest(v1({ permissions: { network: Array.from({ length: 51 }, (_, i) => `host${i}.example.com`) } })).errors).to.deep.equal(['"permissions.network" can have at most 50 entries'])
    })

    it('should reject unknown permissions and values that are not valid', () => {
      const { errors } = validatePluginManifest(v1({ permissions: { files: true, users: 'yes', events: ['no.such.event'], network: 'example.com' } }))
      expect(errors).to.have.length(4)
      expect(errors[0]).to.equal('"permissions" has unknown permissions: files. Known permissions: network, events, libraryItems, users, fullAccess, htmlPages')
      expect(errors[1]).to.equal('"permissions.users" must be true or false')
      expect(errors[2]).to.match(/^"permissions\.events" must be an array of server events: libraryItem\.added, /)
      expect(errors[3]).to.equal('"permissions.network" must be an array')
      expect(validatePluginManifest(v1({ permissions: [] })).errors).to.deep.equal(['"permissions" must be an object'])
    })

    it('should validate the permissions of a release in a repository index without config fields', () => {
      const errors = []
      expect(validatePermissions({ network: [{ configField: 'anything' }] }, 1, errors, { path: 'plugins[0].releases[0].permissions' })).to.deep.equal({ ...none, network: [{ configField: 'anything' }] })
      expect(errors).to.deep.equal([])
      validatePermissions({ users: 1 }, 1, errors, { path: 'plugins[0].releases[0].permissions' })
      expect(errors).to.deep.equal(['"plugins[0].releases[0].permissions.users" must be true or false'])
    })

    it('should find the permissions that were not approved', () => {
      const wanted = { network: ['api.example.com', { configField: 'url' }], events: ['user.login'], libraryItems: true, users: false, fullAccess: false, htmlPages: false }
      expect(getUnapprovedPermissions(wanted, null)).to.deep.equal(wanted)
      expect(getUnapprovedPermissions(none, null)).to.be.null
      expect(getUnapprovedPermissions(wanted, wanted)).to.be.null
      expect(getUnapprovedPermissions(wanted, { ...none, network: ['api.example.com'], events: ['user.login'] })).to.deep.equal({ ...none, network: [{ configField: 'url' }], libraryItems: true })
      // "*" covers every host, full access covers everything
      expect(getUnapprovedPermissions(wanted, { ...none, network: ['*'] })).to.deep.equal({ ...none, events: ['user.login'], libraryItems: true })
      expect(getUnapprovedPermissions(wanted, { ...none, fullAccess: true })).to.be.null
      expect(getUnapprovedPermissions({ ...none, fullAccess: true }, wanted)).to.deep.equal({ ...none, fullAccess: true })
    })

    it('should merge and describe permissions', () => {
      const a = { network: ['a.example.com', { configField: 'url' }], events: ['user.login'], libraryItems: true, users: false, fullAccess: false, htmlPages: false }
      const b = { network: [{ configField: 'url' }, '*'], events: ['user.login', 'libraryItem.added'], libraryItems: false, users: true, fullAccess: false, htmlPages: false }
      expect(mergePermissions(a, b)).to.deep.equal({ network: ['a.example.com', { configField: 'url' }, '*'], events: ['user.login', 'libraryItem.added'], libraryItems: true, users: true, fullAccess: false, htmlPages: false })
      expect(mergePermissions(null, b)).to.equal(b)
      expect(mergePermissions(a, null)).to.equal(a)

      expect(describePermissions(mergePermissions(a, b))).to.equal('connect to a.example.com, the host in the "url" setting, any host; server events user.login, libraryItem.added; read library items; look up users')
      expect(describePermissions({ ...none, fullAccess: true })).to.equal('full access to the server')
      expect(describePermissions(none)).to.equal('none')
    })

    it('should normalize network hosts like the plugin process parses them', () => {
      expect(normalizeNetworkHost(' Example.COM.:443 ')).to.equal('example.com:443')
      expect(normalizeNetworkHost('[::1]')).to.equal('[::1]')
      expect(normalizeNetworkHost('*:8080')).to.equal('*:8080')
      expect(normalizeNetworkHost('-bad.example.com')).to.be.null
      expect(normalizeNetworkHost('example.com:0')).to.be.null
      expect(normalizeNetworkHost(null)).to.be.null
    })
  })

  describe('pages', () => {
    const v1 = (pages) => baseManifest({ apiVersion: 1, pages })

    it('should accept pages, admin only by default', () => {
      const { manifest, errors } = validatePluginManifest(
        v1([
          { name: 'reports', label: 'Reports', labelKey: 'LabelReports', icon: 'bar_chart' },
          { name: 'mine', label: 'Mine', access: 'user' }
        ])
      )
      expect(errors).to.deep.equal([])
      expect(manifest.pages).to.deep.equal([
        { name: 'reports', label: 'Reports', labelKey: 'LabelReports', icon: 'bar_chart', access: 'admin', html: null },
        { name: 'mine', label: 'Mine', icon: null, access: 'user', html: null }
      ])
    })

    it('should reject pages that are not valid', () => {
      const { errors } = validatePluginManifest(
        v1([
          { name: 'a', label: '' },
          { name: 'b', label: 'B', access: 'guest' },
          { name: 'c', label: 'C', icon: '<svg>' },
          { name: 'c', label: 'Again' },
          { name: '1bad', label: 'Bad' }
        ])
      )
      expect(errors).to.include('"pages[0].label" is required')
      expect(errors).to.include('"pages[1].access" must be one of user, admin, root')
      expect(errors).to.include('"pages[2].icon" must be the name of a Material Symbols icon, like "bar_chart"')
      expect(errors.some((error) => error.startsWith('"pages[3].name"'))).to.be.true
      expect(errors.some((error) => error.startsWith('"pages[4].name"'))).to.be.true
      expect(validatePluginManifest(v1(Array.from({ length: 21 }, (_, i) => ({ name: `page${i}`, label: 'Page' })))).errors[0]).to.match(/at most 20/)
    })
  })

  describe('validateFormValues with rules and conditions', () => {
    /**
     * @param {Object[]} formFields
     * @returns {Object[]} the normalized fields
     */
    const normalize = (formFields) => {
      const { manifest, errors } = validatePluginManifest(baseManifest({ apiVersion: 1, config: { formFields } }))
      expect(errors).to.deep.equal([])
      return manifest.config.formFields
    }

    it('should check lists of values', () => {
      const formFields = normalize([
        { name: 'formats', type: 'select', label: 'Formats', options: ['mp3', 'm4b', 'flac'], multiple: true, maxItems: 2 },
        { name: 'libraries', type: 'library', label: 'Libraries', multiple: true },
        { name: 'tags', type: 'tags', label: 'Tags' }
      ])
      expect(validateFormValues(formFields, { formats: 'mp3', libraries: ['lib_1', 'lib_1'], tags: [' a ', '', 'b', 'a'] })).to.deep.equal({ values: { formats: ['mp3'], libraries: ['lib_1'], tags: ['a', 'b'] }, errors: [], hiddenFields: [] })
      expect(validateFormValues(formFields, {})).to.deep.equal({ values: { formats: [], libraries: [], tags: [] }, errors: [], hiddenFields: [] })
      expect(validateFormValues(formFields, { formats: ['mp3', 'm4b', 'flac'] }).errors).to.deep.equal(['"Formats" can have at most 2 values'])
      expect(validateFormValues(formFields, { formats: ['ogg'] }).errors).to.deep.equal(['"Formats" can only contain mp3, m4b, flac'])
      expect(validateFormValues(formFields, { libraries: ['../x'] }).errors).to.deep.equal(['"Libraries" has an invalid id'])
      expect(validateFormValues(formFields, { tags: [5] }).errors).to.deep.equal(['"Tags" must be a list of text values'])
      expect(validateFormValues(formFields, { tags: ['x'.repeat(201)] }).errors).to.deep.equal(['Each value of "Tags" must be at most 200 characters'])
      expect(validateFormValues(formFields, { tags: Array.from({ length: DEFAULT_MAX_ITEMS + 1 }, (_, index) => `t${index}`) }).errors).to.deep.equal([`"Tags" can have at most ${DEFAULT_MAX_ITEMS} values`])
      expect(validateFormValues(normalize([{ name: 'tags', type: 'tags', label: 'Tags', required: true }]), { tags: ['  '] }).errors).to.deep.equal(['"Tags" is required'])
    })

    it('should check numbers and text against the field rules', () => {
      const formFields = normalize([
        { name: 'port', type: 'number', label: 'Port', min: 1, max: 65535 },
        { name: 'code', type: 'text', label: 'Code', minLength: 2, pattern: '[A-Z]+' },
        { name: 'library', type: 'library', label: 'Library' }
      ])
      expect(validateFormValues(formFields, { port: '443', code: 'AB', library: 'abc-123' }).values).to.deep.equal({ port: 443, code: 'AB', library: 'abc-123' })
      expect(validateFormValues(formFields, { port: 0 }).errors).to.deep.equal(['"Port" must be at least 1'])
      expect(validateFormValues(formFields, { port: 70000 }).errors).to.deep.equal(['"Port" must be at most 65535'])
      expect(validateFormValues(formFields, { code: 'A' }).errors).to.deep.equal(['"Code" must be at least 2 characters'])
      // The pattern must match the whole value
      expect(validateFormValues(formFields, { code: 'ABc' }).errors).to.deep.equal(['"Code" is not in the expected format'])
      expect(validateFormValues(formFields, { library: ['a'] }).errors).to.deep.equal(['"Library" has an invalid id'])
      // An empty optional value does not have to match the rules
      expect(validateFormValues(formFields, { code: '' }).errors).to.deep.equal([])
    })

    it('should not require hidden fields and clear their invalid values', () => {
      const formFields = normalize([
        { name: 'service', type: 'select', label: 'Service', options: ['webhook', 'email'] },
        { name: 'url', type: 'text', label: 'URL', required: true, showIf: { field: 'service', equals: 'webhook' } },
        { name: 'secure', type: 'checkbox', label: 'Secure', showIf: { field: 'url', equals: 'https://example.com' } },
        { type: 'section', label: 'Email', showIf: { field: 'service', equals: 'email' } },
        { name: 'address', type: 'text', label: 'Address', required: true },
        { name: 'count', type: 'number', label: 'Count' },
        { type: 'section', label: 'Other' },
        { name: 'note', type: 'text', label: 'Note', required: true }
      ])
      expect(validateFormValues(formFields, { service: 'webhook', note: 'n' }).errors).to.deep.equal(['"URL" is required'])
      expect(validateFormValues(formFields, { service: 'email', note: 'n' }).errors).to.deep.equal(['"Address" is required'])
      // Hidden values are kept when valid, so they come back when the field is shown again
      expect(validateFormValues(formFields, { service: 'webhook', url: 'https://example.com', secure: true, address: 'kept', count: 'abc', note: 'n' })).to.deep.equal({
        values: { service: 'webhook', url: 'https://example.com', secure: true, address: 'kept', count: null, note: 'n' },
        errors: [],
        hiddenFields: ['address', 'count']
      })
      // "secure" depends on "url", which is hidden when the service is email
      expect(validateFormValues(formFields, { service: 'email', url: 'https://example.com', secure: 'bad', address: 'a', note: 'n' })).to.deep.equal({
        values: { service: 'email', url: 'https://example.com', secure: false, address: 'a', count: null, note: 'n' },
        errors: [],
        hiddenFields: ['url', 'secure']
      })
    })

    it('should compare showIf values with the items of lists', () => {
      const formFields = normalize([
        { name: 'formats', type: 'select', label: 'Formats', options: ['mp3', 'm4b'], multiple: true },
        { name: 'bitrate', type: 'number', label: 'Bitrate', required: true, showIf: { field: 'formats', equals: 'mp3' } }
      ])
      expect(validateFormValues(formFields, { formats: ['m4b'] }).errors).to.deep.equal([])
      expect(validateFormValues(formFields, { formats: ['m4b', 'mp3'] }).errors).to.deep.equal(['"Bitrate" is required'])
    })

    it('getDefaultFormValues should skip sections and copy list defaults', () => {
      const formFields = normalize([
        { type: 'section', label: 'Main' },
        { name: 'tags', type: 'tags', label: 'Tags', default: ['a'] }
      ])
      const defaults = getDefaultFormValues(formFields)
      expect(defaults).to.deep.equal({ tags: ['a'] })
      defaults.tags.push('b')
      expect(formFields[1].default).to.deep.equal(['a'])
    })
  })
})
