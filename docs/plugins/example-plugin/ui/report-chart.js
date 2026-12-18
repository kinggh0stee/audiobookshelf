/* global abs */
// A plugin HTML page: it runs in a sandboxed frame and gets its data from the plugin's own routes, through the web app.

const ISSUE_LABELS = { metadata: 'Wrong metadata', audio: 'Audio problem', chapters: 'Missing or wrong chapters', other: 'Other' }

/**
 * @param {string} tag
 * @param {Object} [props]
 * @param {(Node|string)[]} [children]
 */
function el(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  Object.assign(node, props)
  // Text is added as text nodes: report details come from users and are never treated as HTML
  for (const child of children) node.append(child)
  return node
}

async function load() {
  const { reports } = await abs.get('/reports')
  document.getElementById('summary').textContent = reports.length ? `${reports.length} open report(s)` : 'No open reports.'

  // Reports per issue, as bars
  const counts = {}
  for (const report of reports) counts[report.issue] = (counts[report.issue] || 0) + 1
  const max = Math.max(1, ...Object.values(counts))
  const bars = document.getElementById('bars')
  bars.replaceChildren(...Object.entries(counts).flatMap(([issue, count]) => [el('span', { textContent: ISSUE_LABELS[issue] || issue }), el('div', { className: 'bar', style: `width: ${(count / max) * 100}%` }), el('span', { className: 'abs-muted', textContent: String(count) })]))

  // One row per item, with buttons that use the web app: open the item, or resolve its reports
  const byItem = new Map()
  for (const report of reports) {
    const entry = byItem.get(report.libraryItemId) || { title: report.title, reports: [] }
    entry.reports.push(report)
    byItem.set(report.libraryItemId, entry)
  }
  const rows = [...byItem.entries()].map(([libraryItemId, { title, reports: itemReports }]) => {
    const latest = itemReports[itemReports.length - 1]
    const open = el('button', { type: 'button', textContent: 'Open item', onclick: () => abs.navigate(`/item/${libraryItemId}`) })
    const resolve = el('button', {
      type: 'button',
      className: 'abs-btn abs-btn-success',
      textContent: 'Resolve',
      onclick: async () => {
        resolve.disabled = true
        try {
          const { removed } = await abs.delete(`/reports/${encodeURIComponent(libraryItemId)}`)
          abs.toast(`Resolved ${removed} report(s) for "${title}"`, 'success')
          await load()
        } catch (error) {
          abs.toast(error.message, 'error')
          resolve.disabled = false
        }
      }
    })
    return el('tr', {}, [el('td', { textContent: title }), el('td', { textContent: String(itemReports.length) }), el('td', { textContent: `${latest.username}: ${ISSUE_LABELS[latest.issue] || latest.issue}` }), el('td', {}, [el('div', { className: 'actions' }, [open, resolve])])])
  })
  document.getElementById('items').replaceChildren(...rows)
}

abs.ready.then(load).catch((error) => {
  document.getElementById('summary').textContent = `Could not load reports: ${error.message}`
})
