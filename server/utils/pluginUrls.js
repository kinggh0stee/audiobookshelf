/**
 * Links can have an access token in their query, like the ones for private release downloads
 *
 * @param {string} url
 * @returns {string} the url to log and to show admins, with "?…" in place of the query
 */
function redactUrlQuery(url) {
  const index = url.indexOf('?')
  return index < 0 ? url : `${url.slice(0, index)}?…`
}

module.exports = { redactUrlQuery }
