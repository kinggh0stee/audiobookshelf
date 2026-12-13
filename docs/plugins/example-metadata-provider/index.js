/**
 * Example metadata provider plugin, written for plugin API version 1. See ../README.md for the plugin API.
 *
 * "Open Library (example plugin)" is listed as a provider in Match and in cover search while the plugin runs.
 */

module.exports.init = async (context) => {
  context.log.info('Started')
}

/**
 * Called when a user searches with one of the plugin's metadata providers
 *
 * @param {Object} context plugin API. context.signal aborts when the search times out.
 * @param {string} providerName name from "metadataProviders" in manifest.json
 * @param {{ title: string, author: string|null, isbn: string|null, asin: string|null, mediaType: string }} query
 * @returns {Promise<Object[]>} matches, in the format of custom metadata providers
 */
module.exports.onMetadataSearch = async (context, providerName, query) => {
  const { searchUrl, maxResults } = context.getConfig()
  const url = new URL(searchUrl)
  if (query.isbn) {
    url.searchParams.set('isbn', query.isbn)
  } else {
    url.searchParams.set('title', query.title)
    if (query.author) url.searchParams.set('author', query.author)
  }
  url.searchParams.set('limit', String(maxResults || 10))
  url.searchParams.set('fields', 'title,subtitle,author_name,first_publish_year,publisher,isbn,cover_i,subject,language')

  // A thrown error is logged, and the user gets no matches
  const response = await fetch(url, { signal: context.signal })
  if (!response.ok) throw new Error(`Open Library responded with status ${response.status}`)
  const data = await response.json()

  return (data.docs || []).map((doc) => ({
    title: doc.title,
    subtitle: doc.subtitle,
    author: (doc.author_name || []).join(', '),
    publisher: doc.publisher?.[0],
    publishedYear: doc.first_publish_year ? String(doc.first_publish_year) : undefined,
    isbn: doc.isbn?.[0],
    cover: doc.cover_i ? `https://covers.openlibrary.org/b/id/${doc.cover_i}-L.jpg` : undefined,
    genres: (doc.subject || []).slice(0, 5),
    language: doc.language?.[0]
  }))
}
