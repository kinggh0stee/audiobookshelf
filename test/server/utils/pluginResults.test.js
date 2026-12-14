const { expect } = require('chai')
const { normalizePanel, normalizeRouteResponse, normalizeMetadataMatches, normalizePage, findPageAction, PANEL_MAX_ROWS, MAX_METADATA_MATCHES } = require('../../../server/utils/pluginResults')
const CustomProviderAdapter = require('../../../server/providers/CustomProviderAdapter')

describe('pluginResults', () => {
  describe('normalizePanel', () => {
    it('should keep a valid panel and turn row values into text', () => {
      expect(
        normalizePanel({
          title: 'Ratings',
          text: 'Line 1\nLine 2',
          rows: [
            { label: 'Average', value: 4.5 },
            { label: 'Read', value: true },
            { label: 'Notes', value: null }
          ],
          links: [{ label: 'Open', url: 'http://example.com' }],
          extra: 1
        })
      ).to.deep.equal({
        panel: {
          title: 'Ratings',
          text: 'Line 1\nLine 2',
          rows: [
            { label: 'Average', value: '4.5' },
            { label: 'Read', value: 'true' },
            { label: 'Notes', value: '' }
          ],
          links: [{ label: 'Open', url: 'http://example.com' }]
        }
      })
    })

    it('should return no panel for nothing and for an empty panel', () => {
      expect(normalizePanel(null)).to.deep.equal({ panel: null })
      expect(normalizePanel(undefined)).to.deep.equal({ panel: null })
      expect(normalizePanel({ title: '', rows: [] })).to.deep.equal({ panel: null })
    })

    it('should refuse panels the client cannot show safely', () => {
      const invalid = [
        'text',
        [],
        { title: 5 },
        { title: 'x'.repeat(201) },
        { text: 'x'.repeat(10001) },
        { rows: 'a' },
        { rows: Array.from({ length: PANEL_MAX_ROWS + 1 }, () => ({ label: 'a', value: 'b' })) },
        { rows: [{ label: '', value: 'b' }] },
        { rows: [{ label: 'a', value: {} }] },
        { rows: [{ label: 'a', value: 'x'.repeat(2001) }] },
        { links: [{ label: 'a', url: 'javascript:alert(1)' }] },
        { links: [{ label: 'a', url: 'data:text/html,hi' }] },
        { links: [{ url: 'https://example.com' }] }
      ]
      for (const value of invalid) {
        const result = normalizePanel(value)
        expect(result.panel, JSON.stringify(value).slice(0, 60)).to.be.null
        expect(result.error).to.be.a('string')
      }
    })
  })

  describe('normalizeRouteResponse', () => {
    it('should send the status and the body as JSON', () => {
      expect(normalizeRouteResponse({ status: 201, body: { id: 1 } })).to.deep.equal({ status: 201, json: '{"id":1}' })
      expect(normalizeRouteResponse({ body: [1, 'a'] })).to.deep.equal({ status: 200, json: '[1,"a"]' })
      expect(normalizeRouteResponse({ body: null })).to.deep.equal({ status: 200, json: 'null' })
      expect(normalizeRouteResponse({ status: 404 })).to.deep.equal({ status: 404, json: null })
      expect(normalizeRouteResponse({ status: 599, body: { error: 'x' } })).to.deep.equal({ status: 599, json: '{"error":"x"}' })
      expect(normalizeRouteResponse({ status: 204, body: { ignored: true } })).to.deep.equal({ status: 204, json: null })
      expect(normalizeRouteResponse(undefined)).to.deep.equal({ status: 204, json: null })
    })

    it('should refuse responses it cannot send', () => {
      const circular = {}
      circular.self = circular
      for (const value of ['text', { status: 199 }, { status: 302 }, { status: 304 }, { status: 600 }, { status: 200.5 }, { status: '200' }, { body: () => {} }, { body: circular }, { headers: { 'Set-Cookie': 'a=b' } }]) {
        expect(normalizeRouteResponse(value).error, value.body === circular ? 'circular body' : JSON.stringify(value) || String(value)).to.be.a('string')
      }
    })
  })

  describe('normalizeMetadataMatches', () => {
    it('should keep known keys of the matches like custom metadata providers do', () => {
      const { matches, error } = normalizeMetadataMatches([{ title: 'Dune', series: [{ series: 'Dune', sequence: 1 }, { sequence: 2 }], duration: '3600', isbn: 9780441013593 }, null, 'x', {}])
      expect(error).to.be.undefined
      expect(matches).to.deep.equal([{ title: 'Dune', series: [{ series: 'Dune', sequence: '1' }], duration: 3600, isbn: '9780441013593' }])
    })

    it('should limit the number of matches and report a result that is not an array', () => {
      expect(normalizeMetadataMatches(Array.from({ length: MAX_METADATA_MATCHES + 5 }, (_, index) => ({ title: `Book ${index}` }))).matches).to.have.length(MAX_METADATA_MATCHES)
      expect(normalizeMetadataMatches({ matches: [] })).to.deep.equal({ matches: [], error: 'onMetadataSearch must return an array of matches' })
      expect(normalizeMetadataMatches(undefined)).to.deep.equal({ matches: [] })
    })
  })

  describe('normalizePage', () => {
    const table = (overrides = {}) => ({
      type: 'table',
      columns: [
        { key: 'title', label: 'Title' },
        { key: 'count', label: 'Count' }
      ],
      rows: [{ id: 'a', title: 'A', count: 2 }],
      rowActions: [{ name: 'remove', label: 'Remove' }],
      ...overrides
    })

    it('should check and fill in every block type', () => {
      const { page, error } = normalizePage({
        title: 'Stats',
        blocks: [
          { type: 'heading', text: 'Heading' },
          { type: 'text', text: 'Some text' },
          { type: 'text', text: 'Careful', style: 'warning' },
          {
            type: 'stats',
            items: [
              { label: 'Books', value: 12 },
              { label: 'Done', value: true },
              { label: 'Empty', value: null }
            ]
          },
          table({ rows: [{ id: 'a', title: 'A' }], emptyText: 'Nothing' }),
          { type: 'table', columns: [{ key: 'k', label: 'K' }], rows: [{ k: 'no id needed without row actions' }] },
          { type: 'links', links: [{ label: 'Docs', url: 'https://example.com/docs' }] },
          {
            type: 'form',
            name: 'save',
            formFields: [
              { name: 'note', type: 'text', label: 'Note', default: 'n' },
              { name: 'secret', type: 'password', label: 'Secret' }
            ],
            values: { secret: 'hidden', note: 'kept' }
          },
          {
            type: 'buttons',
            buttons: [
              { name: 'go', label: 'Go', style: 'success', confirm: 'Sure?', data: { id: 1 } },
              { name: 'stop', label: 'Stop' }
            ]
          }
        ]
      })
      expect(error).to.be.undefined
      expect(page.title).to.equal('Stats')
      expect(page.blocks).to.deep.equal([
        { type: 'heading', text: 'Heading' },
        { type: 'text', text: 'Some text', style: 'normal' },
        { type: 'text', text: 'Careful', style: 'warning' },
        {
          type: 'stats',
          items: [
            { label: 'Books', value: '12' },
            { label: 'Done', value: 'true' },
            { label: 'Empty', value: '' }
          ]
        },
        {
          type: 'table',
          columns: [
            { key: 'title', label: 'Title' },
            { key: 'count', label: 'Count' }
          ],
          rows: [{ id: 'a', cells: ['A', ''] }],
          rowActions: [{ name: 'remove', label: 'Remove', style: 'primary', confirm: null }],
          emptyText: 'Nothing'
        },
        { type: 'table', columns: [{ key: 'k', label: 'K' }], rows: [{ id: null, cells: ['no id needed without row actions'] }], rowActions: [], emptyText: null },
        { type: 'links', links: [{ label: 'Docs', url: 'https://example.com/docs' }] },
        // Password fields always start empty
        { type: 'form', name: 'save', submitLabel: null, formFields: page.blocks[7].formFields, values: { note: 'kept' } },
        {
          type: 'buttons',
          buttons: [
            { name: 'go', label: 'Go', style: 'success', confirm: 'Sure?', data: { id: 1 } },
            { name: 'stop', label: 'Stop', style: 'primary', confirm: null, data: null }
          ]
        }
      ])
      expect(normalizePage({}).page).to.deep.equal({ title: null, blocks: [] })
    })

    it('should reject pages that are not valid', () => {
      const cases = [
        [null, 'onPage must return an object: { title, blocks }'],
        [{ blocks: {} }, '"blocks" must be an array of at most 100 entries'],
        [{ blocks: [{ type: 'html', html: '<b>' }] }, '"blocks[0].type" must be one of heading, text, stats, table, links, form, buttons'],
        [{ blocks: [{ type: 'heading' }] }, '"blocks[0].text" is required'],
        [{ blocks: [{ type: 'text', text: 'x', style: 'red' }] }, '"blocks[0].style" must be one of normal, muted, success, warning, error'],
        [{ blocks: [table({ rows: [{ title: 'no id' }] })] }, '"blocks[0].rows[0].id" is required'],
        [{ blocks: [table({ rows: [{ id: 'a' }, { id: 'a' }] })] }, '"blocks[0].rows[1].id" "a" is used by another row'],
        [{ blocks: [table({ rows: [{ id: 'a', title: { nested: true } }] })] }, '"blocks[0].rows[0].title" must be a string, number, boolean or null'],
        [{ blocks: [table({ columns: [] })] }, '"blocks[0].columns" must have at least one column'],
        [{ blocks: [{ type: 'links', links: [{ label: 'x', url: 'javascript:alert(1)' }] }] }, '"blocks[0].links[0]" must be { label, url } with an http(s) url'],
        [{ blocks: [{ type: 'form', name: 'f', formFields: [] }] }, '"blocks[0].formFields" must have at least one field'],
        [{ blocks: [{ type: 'form', name: 'f', formFields: [{ name: 'u', type: 'user', label: 'User' }] }] }, null],
        [{ blocks: [{ type: 'buttons', buttons: [{ name: 'b', label: 'B', data: 'text' }] }] }, '"blocks[0].buttons[0].data" must be an object of at most 10000 characters of JSON'],
        [{ blocks: [{ type: 'buttons', buttons: [{ name: 'b', label: 'B', data: { big: 'x'.repeat(10000) } }] }] }, '"blocks[0].buttons[0].data" must be an object of at most 10000 characters of JSON'],
        [{ blocks: [{ type: 'buttons', buttons: [{ name: 'b', label: 'B', style: 'red' }] }] }, '"blocks[0].buttons[0].style" must be one of primary, success, error'],
        // Action names are unique on the page
        [
          {
            blocks: [
              { type: 'form', name: 'save', formFields: [{ name: 'n', type: 'text', label: 'N' }] },
              { type: 'buttons', buttons: [{ name: 'save', label: 'Save' }] }
            ]
          },
          '"blocks[1].buttons[0].name" "save" is used by another action on the page'
        ],
        [{ blocks: [{ type: 'buttons', buttons: [{ name: 'bad name', label: 'B' }] }] }, '"blocks[0].buttons[0].name" must start with a letter and contain only letters, numbers, "_" or "-"']
      ]
      for (const [value, message] of cases) {
        const { page, error } = normalizePage(value)
        expect(page, JSON.stringify(value)).to.be.null
        if (message) expect(error).to.equal(message)
        else expect(error).to.be.a('string')
      }
    })

    it('should find the actions on a page', () => {
      const { page } = normalizePage({
        blocks: [table(), { type: 'form', name: 'save', formFields: [{ name: 'n', type: 'text', label: 'N' }] }, { type: 'buttons', buttons: [{ name: 'go', label: 'Go', data: { x: 1 } }] }]
      })
      expect(findPageAction(page, 'save', null)).to.deep.equal({ type: 'form', form: page.blocks[1] })
      expect(findPageAction(page, 'go', null)).to.deep.equal({ type: 'button', button: page.blocks[2].buttons[0] })
      expect(findPageAction(page, 'remove', 'a')).to.deep.equal({ type: 'row', action: page.blocks[0].rowActions[0], rowId: 'a' })
      // Only rows on the page
      expect(findPageAction(page, 'remove', 'b')).to.be.null
      expect(findPageAction(page, 'remove', null)).to.be.null
      expect(findPageAction(page, 'missing', null)).to.be.null
    })
  })

  describe('CustomProviderAdapter.normalizeMatch', () => {
    it('should convert values and sanitize the description', () => {
      expect(CustomProviderAdapter.normalizeMatch({ title: 'A', author: ['B', 'C'], tags: 'x, y, x', genres: [1], description: '<b>ok</b><img src=x onerror=alert(1)>', unknown: true })).to.deep.equal({ title: 'A', author: 'B,C', tags: ['x', 'y'], description: '<b>ok</b>' })
    })
  })
})
