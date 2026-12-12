const { expect } = require('chai')
const { validatePluginManifest, validateFormValues, getDefaultFormValues } = require('../../../server/utils/pluginManifest')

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
        author: null,
        repositoryUrl: null,
        documentationUrl: null,
        requiredServerVersion: null,
        config: null,
        extensions: []
      })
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
      expect(validatePluginManifest(baseManifest({ requiredServerVersion: '>=2.39.0' })).manifest.requiredServerVersion).to.equal('>=2.39.0')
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
        { name: 'requestAddress', type: 'text', label: 'Request address', description: null, placeholder: null, required: true, default: null },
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
