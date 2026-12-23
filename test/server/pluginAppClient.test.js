const { expect } = require('chai')
const Path = require('path')

const { createPluginAppClient, getFormDefaults, getShownFields, getValuesToSend, KNOWN_FORMAT_VERSION } = require(Path.resolve(process.cwd(), 'docs/plugins/app-client/pluginAppClient.js'))
const PluginManager = require('../../server/managers/PluginManager')
const { EXTENSION_TARGETS, FORM_FIELD_TYPES, validateFormFields, validateFormValues } = require('../../server/utils/pluginManifest')
const { PAGE_BLOCK_TYPES } = require('../../server/utils/pluginResults')

const PLUGIN_ID = '0d7e3c51-2f4a-4b6c-9d8e-1a2b3c4d5e6f'

function extensionsResponse({ version = 1 } = {}) {
  return {
    capabilities: { version, extensionTargets: EXTENSION_TARGETS, panelTargets: ['item.detail.panel'], pageBlockTypes: PAGE_BLOCK_TYPES, formFieldTypes: FORM_FIELD_TYPES },
    plugins: [
      {
        id: PLUGIN_ID,
        name: 'Example',
        version: '1.0.0',
        strings: { 'action.report': 'Problem melden', 'prompt.message': 'Was ist los?', 'field.reason': 'Grund', 'option.audio': 'Ton', 'page.reports': 'Meldungen' },
        hasUserConfig: false,
        pages: [
          { name: 'reports', label: 'Reports', labelKey: 'page.reports', icon: 'flag', type: 'blocks' },
          { name: 'chart', label: 'Chart', labelKey: null, icon: null, type: 'html' }
        ],
        extensions: [
          {
            name: 'report',
            target: 'item.detail.actions',
            label: 'Report a problem',
            labelKey: 'action.report',
            prompt: {
              message: 'What is wrong?',
              messageKey: 'prompt.message',
              formFields: [{ name: 'reason', type: 'select', label: 'Reason', labelKey: 'field.reason', options: [{ value: 'audio', label: 'Audio', labelKey: 'option.audio' }] }]
            }
          },
          { name: 'notes', target: 'item.detail.actions', label: 'Add notes', prompt: { message: 'Notes', formFields: [{ name: 'tags', type: 'tags', label: 'Tags' }] } },
          { name: 'refresh', target: 'item.detail.actions', label: 'Refresh' },
          { name: 'info', target: 'item.detail.panel', label: 'Info' },
          { name: 'bulk', target: 'library.toolbar.actions', label: 'Bulk' }
        ]
      }
    ]
  }
}

/** A fake server: records requests and answers from a table of "METHOD path" */
function fakeServer(responses) {
  const calls = []
  const request = async (method, path, body) => {
    calls.push({ method, path, body })
    const key = `${method} ${path}`
    if (!(key in responses)) throw Object.assign(new Error(`HTTP 404 ${key}`), { status: 404 })
    const value = responses[key]
    if (value instanceof Error) throw value
    return typeof value === 'function' ? value(body) : value
  }
  return { request, calls }
}

const supported = { extensionTargets: ['item.detail.actions', 'item.detail.panel'], pageBlockTypes: ['heading', 'text', 'form'], formFieldTypes: ['text', 'select', 'checkbox'] }

describe('pluginAppClient (docs/plugins/app-client)', () => {
  it('should know the format the server sends', () => {
    expect(KNOWN_FORMAT_VERSION).to.equal(PluginManager.getCapabilities().version)
  })

  it('should load the extensions the app can show, translated', async () => {
    const server = fakeServer({ 'GET /api/plugins/extensions?lang=pt-br': extensionsResponse() })
    const client = createPluginAppClient({ request: server.request, supported })
    expect(await client.load('pt-br')).to.equal(true)
    expect(client.isCompatible()).to.equal(true)

    const actions = client.getExtensions('item.detail.actions')
    expect(actions.map((a) => [a.name, a.label, a.canRunInApp])).to.deep.equal([
      ['report', 'Problem melden', true],
      ['notes', 'Add notes', false],
      ['refresh', 'Refresh', true]
    ])
    expect(actions[0].prompt.message).to.equal('Was ist los?')
    expect(actions[0].prompt.formFields[0]).to.deep.include({ label: 'Grund' })
    expect(actions[0].prompt.formFields[0].options).to.deep.equal([{ value: 'audio', label: 'Ton', labelKey: 'option.audio' }])
    expect(actions[2].prompt).to.equal(null)
    expect(actions[0]).to.include({ pluginId: PLUGIN_ID, pluginName: 'Example', target: 'item.detail.actions' })

    expect(client.getExtensions('item.detail.panel').map((e) => e.name)).to.deep.equal(['info'])
    // Targets the app does not support, and unknown ones, are left out
    expect(client.getExtensions('library.toolbar.actions')).to.deep.equal([])
    expect(client.getExtensions('future.target')).to.deep.equal([])
    // HTML pages are listed with their type, so the app can open them in the web client
    expect(client.getPages()).to.deep.equal([
      { pluginId: PLUGIN_ID, pluginName: 'Example', name: 'reports', label: 'Meldungen', icon: 'flag', type: 'blocks' },
      { pluginId: PLUGIN_ID, pluginName: 'Example', name: 'chart', label: 'Chart', icon: null, type: 'html' }
    ])
  })

  it('should show nothing when plugins are off or the format is newer', async () => {
    let server = fakeServer({})
    let client = createPluginAppClient({ request: server.request, supported })
    expect(await client.load()).to.equal(false)
    expect(server.calls[0].path).to.equal('/api/plugins/extensions')
    expect(client.getExtensions('item.detail.actions')).to.deep.equal([])

    server = fakeServer({ 'GET /api/plugins/extensions': extensionsResponse({ version: KNOWN_FORMAT_VERSION + 1 }) })
    client = createPluginAppClient({ request: server.request, supported })
    expect(await client.load()).to.equal(false)
    expect(client.isCompatible()).to.equal(false)
    expect(client.getExtensions('item.detail.actions')).to.deep.equal([])
    expect(client.getPages()).to.deep.equal([])
  })

  it('should keep the plugins when the server cannot be reached or refuses the request', async () => {
    const responses = { 'GET /api/plugins/extensions?lang=pt-br': extensionsResponse() }
    const client = createPluginAppClient({ request: fakeServer(responses).request, supported })
    await client.load('pt-br')
    for (const failure of [new Error('Network request failed'), Object.assign(new Error('Unauthorized'), { status: 401 }), Object.assign(new Error('oops'), { status: 500 })]) {
      responses['GET /api/plugins/extensions?lang=fr'] = failure
      expect(await client.load('fr').catch((error) => error)).to.equal(failure)
      expect(client.getExtensions('item.detail.actions').map((action) => action.label)).to.deep.equal(['Problem melden', 'Add notes', 'Refresh'])
    }
    // Plugins were turned off since
    expect(await client.load('de')).to.equal(false)
    expect(client.getExtensions('item.detail.actions')).to.deep.equal([])
  })

  it('should run actions and load panels with the bodies and queries the server reads', async () => {
    const server = fakeServer({
      'GET /api/plugins/extensions': extensionsResponse(),
      [`POST /api/plugins/${PLUGIN_ID}/action`]: (body) => ({ message: body.data.reason === 'audio' ? 'Reported' : '' }),
      [`GET /api/plugins/${PLUGIN_ID}/panels/info?entityId=item%2F1`]: { panel: { title: 'Info', text: null, rows: [{ label: 'A', value: '1' }], links: [] } }
    })
    const client = createPluginAppClient({ request: server.request, supported })
    await client.load()
    const [report, , refresh] = client.getExtensions('item.detail.actions')
    expect(await client.runAction(report, 'item-1', { reason: 'audio' })).to.deep.equal({ message: 'Reported' })
    expect(server.calls[1].body).to.deep.equal({ extension: 'report', entityId: 'item-1', data: { reason: 'audio' } })
    expect(await client.runAction(refresh, 'item-1')).to.deep.equal({ message: null })
    expect(server.calls[2].body).to.deep.equal({ extension: 'refresh', entityId: 'item-1', data: {} })

    const [info] = client.getExtensions('item.detail.panel')
    expect((await client.loadPanel(info, 'item/1')).rows).to.deep.equal([{ label: 'A', value: '1' }])
  })

  it('should pass on the reason the server gives when an action fails', async () => {
    const server = fakeServer({ 'GET /api/plugins/extensions': extensionsResponse(), [`POST /api/plugins/${PLUGIN_ID}/action`]: new Error('"Reason" is required') })
    const client = createPluginAppClient({ request: server.request, supported })
    await client.load()
    const error = await client.runAction(client.getExtensions('item.detail.actions')[0], 'item-1', {}).catch((e) => e)
    expect(error.message).to.equal('"Reason" is required')
  })

  it('should leave out page blocks the app cannot show, and mark forms with fields it cannot show', async () => {
    const pagePath = `/api/plugins/${PLUGIN_ID}/pages/reports`
    const server = fakeServer({
      'GET /api/plugins/extensions?lang=de': extensionsResponse(),
      [`GET ${pagePath}?lang=de`]: {
        plugin: { id: PLUGIN_ID, name: 'Example' },
        page: { name: 'reports', label: 'Reports', labelKey: 'page.reports', icon: 'flag' },
        content: {
          title: 'Reports',
          blocks: [
            { type: 'heading', text: 'Open' },
            { type: 'table', columns: [], rows: [] },
            { type: 'form', name: 'filter', formFields: [{ name: 'q', type: 'text', label: 'Search', labelKey: 'field.reason' }] },
            { type: 'form', name: 'assign', formFields: [{ name: 'who', type: 'user', label: 'User' }] }
          ]
        }
      },
      [`POST ${pagePath}/action`]: { message: 'Done' }
    })
    const client = createPluginAppClient({ request: server.request, supported })
    await client.load('de')
    const page = client.getPages()[0]
    const shown = await client.loadPage(page)
    expect(shown.label).to.equal('Meldungen')
    expect(shown.hasUnsupported).to.equal(true)
    expect(shown.blocks.map((b) => [b.type, b.canShow])).to.deep.equal([
      ['heading', undefined],
      ['form', true],
      ['form', false]
    ])
    expect(shown.blocks[1].formFields[0].label).to.equal('Grund')

    expect(await client.runPageAction(page, { action: 'filter', values: { q: 'x' } })).to.deep.equal({ message: 'Done' })
    expect(server.calls.at(-1).body).to.deep.equal({ action: 'filter', values: { q: 'x' }, lang: 'de' })
    await client.runPageAction(page, { action: 'resolve', rowId: 'r1' })
    expect(server.calls.at(-1).body).to.deep.equal({ action: 'resolve', rowId: 'r1', lang: 'de' })

    expect(client.webClientPageUrl('https://abs.example.com/audiobookshelf/', page)).to.equal(`https://abs.example.com/audiobookshelf/plugins/${PLUGIN_ID}/reports`)
  })

  it('should fill defaults, hide fields like the web client, and send values the server accepts', () => {
    const errors = []
    const formFields = validateFormFields(
      [
        { name: 'kind', type: 'select', label: 'Kind', required: true, default: 'audio', options: ['audio', 'text'] },
        { name: 'minute', type: 'number', label: 'Minute', required: true, showIf: { field: 'kind', equals: 'audio' } },
        { name: 'urgent', type: 'checkbox', label: 'Urgent' },
        { name: 'note', type: 'textarea', label: 'Note' },
        { type: 'section', label: 'Text problems', showIf: { field: 'kind', equals: 'text' } },
        { name: 'page', type: 'number', label: 'Page', required: true }
      ],
      'prompt.formFields',
      errors
    )
    expect(errors).to.deep.equal([])

    const values = getFormDefaults(formFields)
    expect(values).to.deep.equal({ kind: 'audio', minute: null, urgent: false, note: '', page: null })
    expect(getShownFields(formFields, values).map((f) => f.name || f.type)).to.deep.equal(['kind', 'minute', 'urgent', 'note'])

    values.minute = 12
    let sent = getValuesToSend(formFields, values)
    expect(sent).to.deep.equal({ kind: 'audio', minute: 12, urgent: false, note: '' })
    let result = validateFormValues(formFields, sent)
    expect(result.errors).to.deep.equal([])

    values.kind = 'text'
    expect(getShownFields(formFields, values).map((f) => f.name || f.type)).to.deep.equal(['kind', 'urgent', 'note', 'section', 'page'])
    sent = getValuesToSend(formFields, values)
    expect(sent).to.not.have.property('minute')
    result = validateFormValues(formFields, sent)
    expect(result.errors).to.deep.equal(['"Page" is required'])
    expect(result.hiddenFields).to.deep.equal(['minute'])
  })
})
