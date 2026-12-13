const { expect } = require('chai')
const { validatePluginManifest, validateFormValues, getDefaultFormValues, redactSecrets, DEFAULT_TEXT_MAX_LENGTH, TEXT_MAX_LENGTH_LIMIT } = require('../../../server/utils/pluginManifest')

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
        config: null,
        extensions: []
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
})
