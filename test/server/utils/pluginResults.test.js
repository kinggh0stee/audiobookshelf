const { expect } = require('chai')
const { normalizePanel, normalizeRouteResponse, normalizeMetadataMatches, PANEL_MAX_ROWS, MAX_METADATA_MATCHES } = require('../../../server/utils/pluginResults')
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

  describe('CustomProviderAdapter.normalizeMatch', () => {
    it('should convert values and sanitize the description', () => {
      expect(CustomProviderAdapter.normalizeMatch({ title: 'A', author: ['B', 'C'], tags: 'x, y, x', genres: [1], description: '<b>ok</b><img src=x onerror=alert(1)>', unknown: true })).to.deep.equal({ title: 'A', author: 'B,C', tags: ['x', 'y'], description: '<b>ok</b>' })
    })
  })
})
