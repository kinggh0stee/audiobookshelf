const Path = require('path')
const crypto = require('crypto')
const axios = require('axios')
const semver = require('semver')
const { Transform } = require('stream')
const { pipeline } = require('stream/promises')
const uuidv4 = require('uuid').v4

const fs = require('../libs/fsExtra')
const StreamZip = require('../libs/nodeStreamZip')
const Logger = require('../Logger')
const Database = require('../Database')
const PluginManager = require('./PluginManager')
const { version: serverVersion } = require('../../package.json')
const { SUPPORTED_API_VERSIONS, validatePermissions } = require('../utils/pluginManifest')
const { redactUrlQuery } = require('../utils/pluginUrls')
const { normalizePublicKey, getKeyId } = require('../utils/pluginSignature')

/** Key of the settings row that stores the list of plugin repositories */
const SETTINGS_KEY = 'plugin-repositories'
const MAX_REPOSITORIES = 50
/** Limits for a repository index file */
const INDEX_MAX_BYTES = 5 * 1024 * 1024
const INDEX_MAX_PLUGINS = 1000
const INDEX_MAX_RELEASES = 100
const INDEX_TIMEOUT_MS = 15000
/** A repository index is fetched again when it is older than this */
const INDEX_CACHE_MAX_AGE_MS = 15 * 60 * 1000
/** Limits for a plugin download */
const DOWNLOAD_MAX_BYTES = 100 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000
const MAX_REDIRECTS = 5
const REDIRECT_STATUSES = [301, 302, 303, 307, 308]
const ZIP_MAX_ENTRIES = 10000
const ZIP_MAX_UNCOMPRESSED_BYTES = 300 * 1024 * 1024

const PLUGIN_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SHA256_REGEX = /^[0-9a-f]{64}$/i

/**
 * @typedef PluginRepository A plugin repository the root user added
 * @property {string} id
 * @property {string} url URL of the repository index (JSON)
 * @property {string} name Name from the index when it was added
 * @property {number} addedAt
 *
 * @typedef RepositoryRelease
 * @property {string} version
 * @property {number} apiVersion
 * @property {string|null} requiredServerVersion
 * @property {string} downloadUrl
 * @property {string} sha256 lowercase hex
 * @property {import('../utils/pluginManifest').PluginPermissions|null} permissions from the release's manifest, null when the index does not list them
 * @property {string|null} changelog
 * @property {string|null} releasedAt
 *
 * @typedef RepositoryPlugin
 * @property {string} id
 * @property {string} name
 * @property {string|null} owner
 * @property {string|null} description
 * @property {string|null} repositoryUrl
 * @property {string|null} documentationUrl
 * @property {string|null} publicKey base64 Ed25519 key the plugin's releases are signed with. Releases that are not signed with it are refused.
 * @property {RepositoryRelease[]} releases newest first
 *
 * @typedef RepositoryIndex
 * @property {string} name
 * @property {string|null} description
 * @property {RepositoryPlugin[]} plugins
 * @property {string[]} warnings Why entries were skipped
 *
 * @typedef CachedIndex
 * @property {string} url
 * @property {RepositoryIndex|null} index
 * @property {string|null} error
 * @property {number} fetchedAt
 */

const isPlainObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && !!value.trim()
const optionalString = (value) => (typeof value === 'string' && value.trim() ? value : null)

/**
 * @param {*} value
 * @param {string} [baseUrl] relative urls are resolved against it
 * @returns {string|null} the absolute http(s) url
 */
function toHttpUrl(value, baseUrl) {
  if (!isNonEmptyString(value)) return null
  try {
    const url = new URL(value, baseUrl)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

class InsecureRedirectError extends Error {}

/**
 * @param {string} name name of an entry in a plugin zip
 * @returns {string} its path in the plugin folder, with "/" between folders. Some Windows programs write "\" in zips, for example Compress-Archive in PowerShell 5.1.
 * @throws {Error} if the path leads out of the plugin folder
 */
function getZipEntryPath(name) {
  const path = name.replace(/\\/g, '/')
  if (/^\w+:|^\/|(^|\/)\.\.(\/|$)/.test(path)) throw new Error(`Malicious entry: ${name}`)
  return path
}

/**
 * Get a url and follow its redirects. A https url must not redirect to http, where anyone on the network path could
 * change the answer, and send the server on to a https url of their own. So every redirect is checked, not only the last.
 * axios has a hook for that, but setting it turns off the HTTP(S)_PROXY settings for the redirects.
 *
 * @param {string} url
 * @param {Object} config for axios
 * @param {string} insecureMessage error message for a redirect from https to http
 * @returns {Promise<import('axios').AxiosResponse>} with status 200
 */
async function getWithRedirects(url, config, insecureMessage) {
  let currentUrl = url
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await axios.get(currentUrl, { ...config, maxRedirects: 0, validateStatus: (status) => status === 200 || REDIRECT_STATUSES.includes(status) })
    if (!REDIRECT_STATUSES.includes(response.status)) return response
    if (typeof response.data?.destroy === 'function') response.data.destroy()
    const nextUrl = toHttpUrl(response.headers.location, currentUrl)
    if (!nextUrl) throw new Error(`the server answered with HTTP ${response.status} without a usable address`)
    if (url.startsWith('https:') && !nextUrl.startsWith('https:')) throw new InsecureRedirectError(insecureMessage)
    currentUrl = nextUrl
  }
  throw new Error('there were too many redirects')
}

/**
 * @param {*} input
 * @returns {{ url?: string, error?: string }}
 */
function validateRepositoryUrl(input) {
  if (!isNonEmptyString(input)) return { error: 'Enter the URL of the repository index' }
  let url = null
  try {
    url = new URL(input.trim())
  } catch {
    return { error: 'The repository URL is not a valid URL' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { error: 'The repository URL must start with http:// or https://' }
  }
  if (url.username || url.password) {
    return { error: 'The repository URL cannot contain a username or password' }
  }
  url.hash = ''
  return { url: url.toString() }
}

/**
 * Validate a repository index. Invalid plugins and releases are skipped with a warning.
 *
 * @param {*} json
 * @param {string} indexUrl relative download urls are resolved against it
 * @returns {{ index: RepositoryIndex|null, error: string|null }}
 */
function parseRepositoryIndex(json, indexUrl) {
  if (!isPlainObject(json)) return { index: null, error: 'The repository index must be a JSON object' }
  if (!isNonEmptyString(json.name)) return { index: null, error: 'The repository index needs a "name"' }
  if (!Array.isArray(json.plugins)) return { index: null, error: 'The repository index needs a "plugins" array' }

  const warnings = []
  /** @type {RepositoryPlugin[]} */
  const plugins = []
  const pluginIds = new Set()
  json.plugins.slice(0, INDEX_MAX_PLUGINS).forEach((plugin, index) => {
    const path = `plugins[${index}]`
    if (!isPlainObject(plugin)) return warnings.push(`${path} is not an object`)
    if (typeof plugin.id !== 'string' || !PLUGIN_ID_REGEX.test(plugin.id)) return warnings.push(`${path} has no valid "id"`)
    const id = plugin.id.toLowerCase()
    if (pluginIds.has(id)) return warnings.push(`${path} has the same id as an earlier plugin`)
    if (!isNonEmptyString(plugin.name)) return warnings.push(`${path} has no "name"`)
    if (!Array.isArray(plugin.releases)) return warnings.push(`${path} has no "releases" array`)
    let publicKey = null
    if (plugin.publicKey !== undefined && plugin.publicKey !== null) {
      publicKey = normalizePublicKey(plugin.publicKey)
      if (!publicKey) return warnings.push(`${path} has an invalid "publicKey" (a base64 Ed25519 public key)`)
    }

    /** @type {RepositoryRelease[]} */
    const releases = []
    plugin.releases.slice(0, INDEX_MAX_RELEASES).forEach((release, releaseIndex) => {
      const releasePath = `${path}.releases[${releaseIndex}]`
      if (!isPlainObject(release)) return warnings.push(`${releasePath} is not an object`)
      if (typeof release.version !== 'string' || !semver.valid(release.version)) return warnings.push(`${releasePath} has no valid "version"`)
      if (releases.some((r) => r.version === release.version)) return warnings.push(`${releasePath} repeats version ${release.version}`)
      const apiVersion = release.apiVersion ?? 0
      if (!Number.isInteger(apiVersion) || apiVersion < 0) return warnings.push(`${releasePath} has an invalid "apiVersion"`)
      if (release.requiredServerVersion !== undefined && release.requiredServerVersion !== null && (typeof release.requiredServerVersion !== 'string' || !semver.validRange(release.requiredServerVersion))) {
        return warnings.push(`${releasePath} has an invalid "requiredServerVersion"`)
      }
      const downloadUrl = toHttpUrl(release.downloadUrl, indexUrl)
      if (!downloadUrl) return warnings.push(`${releasePath} has no valid "downloadUrl"`)
      if (typeof release.sha256 !== 'string' || !SHA256_REGEX.test(release.sha256)) return warnings.push(`${releasePath} has no valid "sha256"`)
      // The permissions in the release's manifest, shown before installing. null when the index does not list them.
      let permissions = null
      if (release.permissions !== undefined || apiVersion < 1) {
        const permissionErrors = []
        const validated = validatePermissions(release.permissions, apiVersion, permissionErrors, { path: `${releasePath}.permissions` })
        if (permissionErrors.length) warnings.push(permissionErrors[0])
        else permissions = validated
      }

      releases.push({
        version: release.version,
        apiVersion,
        requiredServerVersion: release.requiredServerVersion || null,
        downloadUrl,
        sha256: release.sha256.toLowerCase(),
        permissions,
        changelog: optionalString(release.changelog),
        releasedAt: optionalString(release.releasedAt)
      })
    })
    if (!releases.length) return warnings.push(`${path} ("${plugin.name}") has no valid releases`)

    pluginIds.add(id)
    plugins.push({
      id,
      name: plugin.name,
      owner: optionalString(plugin.owner),
      description: optionalString(plugin.description),
      repositoryUrl: toHttpUrl(plugin.repositoryUrl),
      documentationUrl: toHttpUrl(plugin.documentationUrl),
      publicKey,
      releases: releases.sort((a, b) => semver.rcompare(a.version, b.version))
    })
  })
  if (json.plugins.length > INDEX_MAX_PLUGINS) warnings.push(`Only the first ${INDEX_MAX_PLUGINS} plugins are read`)

  return {
    index: {
      name: json.name.trim(),
      description: optionalString(json.description),
      plugins,
      warnings
    },
    error: null
  }
}

/**
 * @param {Error & { response?: { status: number }, code?: string }} error
 * @returns {string}
 */
function describeRequestError(error) {
  if (error.response?.status) return `the server answered with HTTP ${error.response.status}`
  if (error.code === 'ECONNABORTED' || /timeout/i.test(error.message)) return 'the request timed out'
  return error.message
}

/**
 * A plugin installed from a repository belongs to it. Matching the URL too keeps updates
 * working after the repository is removed and added again, which gives it a new id.
 *
 * @param {import('../models/Plugin').PluginSource} source
 * @param {PluginRepository} repository
 * @returns {boolean}
 */
function isSameRepository(source, repository) {
  return source.repositoryId === repository.id || source.repositoryUrl === repository.url
}

/**
 * @param {RepositoryRelease} release
 * @returns {string|null} why the release cannot run on this server
 */
function getReleaseIncompatibility(release) {
  if (!SUPPORTED_API_VERSIONS.includes(release.apiVersion)) {
    return `Needs plugin API version ${release.apiVersion}. This server supports ${SUPPORTED_API_VERSIONS.join(', ')}.`
  }
  if (release.requiredServerVersion && !semver.satisfies(serverVersion, release.requiredServerVersion, { includePrerelease: true })) {
    return `Requires server version "${release.requiredServerVersion}". This server is v${serverVersion}.`
  }
  return null
}

class PluginRepositoryManager {
  constructor() {
    /** @type {Map<string, CachedIndex>} by repository id */
    this.indexCache = new Map()
    this.requestHeaders = {
      'User-Agent': `audiobookshelf/${serverVersion}`
    }
    this.indexTimeoutMs = INDEX_TIMEOUT_MS
    this.downloadTimeoutMs = DOWNLOAD_TIMEOUT_MS
    this.downloadMaxBytes = DOWNLOAD_MAX_BYTES
    /** Changes to the repository list happen one at a time */
    this.writeQueue = Promise.resolve()
  }

  /** @returns {Promise<PluginRepository[]>} */
  async getRepositories() {
    const setting = await Database.models.setting.findByPk(SETTINGS_KEY)
    const repositories = setting?.value?.repositories
    if (!Array.isArray(repositories)) return []
    return repositories.filter((repo) => isPlainObject(repo) && typeof repo.id === 'string' && typeof repo.url === 'string')
  }

  /** @param {PluginRepository[]} repositories */
  async saveRepositories(repositories) {
    await Database.models.setting.upsert({
      key: SETTINGS_KEY,
      value: { id: SETTINGS_KEY, repositories }
    })
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  runExclusive(fn) {
    const result = this.writeQueue.then(fn)
    this.writeQueue = result.then(
      () => {},
      () => {}
    )
    return result
  }

  /**
   * Fetch and validate a repository index
   *
   * @param {string} url
   * @returns {Promise<RepositoryIndex>}
   * @throws {Error} with a message for the root user
   */
  async fetchIndex(url) {
    let response = null
    try {
      response = await getWithRedirects(
        url,
        {
          timeout: this.indexTimeoutMs,
          maxContentLength: INDEX_MAX_BYTES,
          responseType: 'arraybuffer',
          headers: { ...this.requestHeaders, Accept: 'application/json' }
        },
        'The repository redirected from https to http'
      )
    } catch (error) {
      if (error instanceof InsecureRedirectError) throw error
      throw new Error(`Could not load the repository index: ${describeRequestError(error)}`)
    }

    let json = null
    try {
      json = JSON.parse(Buffer.from(response.data).toString('utf8'))
    } catch (error) {
      throw new Error(`The repository index is not valid JSON: ${error.message}`)
    }
    const { index, error } = parseRepositoryIndex(json, url)
    if (error) throw new Error(error)
    return index
  }

  /**
   * Repository index from the cache, fetched again when it is old or `force` is set
   *
   * @param {PluginRepository} repository
   * @param {Object} [options]
   * @param {boolean} [options.force]
   * @returns {Promise<CachedIndex>}
   */
  async getIndex(repository, { force = false } = {}) {
    const cached = this.indexCache.get(repository.id)
    if (!force && cached && cached.url === repository.url && Date.now() - cached.fetchedAt < INDEX_CACHE_MAX_AGE_MS) {
      return cached
    }

    /** @type {CachedIndex} */
    const result = { url: repository.url, index: null, error: null, fetchedAt: Date.now() }
    try {
      result.index = await this.fetchIndex(repository.url)
    } catch (error) {
      result.error = error.message
      Logger.warn(`[PluginRepositoryManager] Repository "${redactUrlQuery(repository.url)}": ${error.message}`)
    }
    this.indexCache.set(repository.id, result)
    return result
  }

  /**
   * @param {*} urlInput
   * @returns {Promise<PluginRepository>}
   * @throws {PluginManager.PluginError}
   */
  addRepository(urlInput) {
    const { PluginError } = PluginManager
    return this.runExclusive(async () => {
      const { url, error } = validateRepositoryUrl(urlInput)
      if (error) throw new PluginError(400, error)

      const repositories = await this.getRepositories()
      if (repositories.some((repo) => repo.url === url)) throw new PluginError(409, 'This repository was already added')
      if (repositories.length >= MAX_REPOSITORIES) throw new PluginError(400, `There can be at most ${MAX_REPOSITORIES} repositories`)

      let index = null
      try {
        index = await this.fetchIndex(url)
      } catch (fetchError) {
        throw new PluginError(400, fetchError.message)
      }

      /** @type {PluginRepository} */
      const repository = { id: uuidv4(), url, name: index.name, addedAt: Date.now() }
      await this.saveRepositories([...repositories, repository])
      this.indexCache.set(repository.id, { url, index, error: null, fetchedAt: Date.now() })
      Logger.info(`[PluginRepositoryManager] Added plugin repository "${index.name}" (${redactUrlQuery(url)})`)
      return repository
    })
  }

  /**
   * Plugins installed from the repository keep running, but are no longer offered updates
   *
   * @param {string} id
   * @throws {PluginManager.PluginError}
   */
  removeRepository(id) {
    const { PluginError } = PluginManager
    return this.runExclusive(async () => {
      const repositories = await this.getRepositories()
      const repository = repositories.find((repo) => repo.id === id)
      if (!repository) throw new PluginError(404, 'Repository not found')
      await this.saveRepositories(repositories.filter((repo) => repo !== repository))
      this.indexCache.delete(id)
      Logger.info(`[PluginRepositoryManager] Removed plugin repository "${repository.name}" (${redactUrlQuery(repository.url)})`)
    })
  }

  /**
   * @param {PluginRepository} repository
   * @param {CachedIndex} cachedIndex
   */
  toRepositoryJSON(repository, cachedIndex) {
    return {
      id: repository.id,
      url: redactUrlQuery(repository.url),
      name: cachedIndex?.index?.name || repository.name,
      description: cachedIndex?.index?.description || null,
      addedAt: repository.addedAt,
      isInsecure: repository.url.startsWith('http:'),
      fetchedAt: cachedIndex?.fetchedAt || null,
      error: cachedIndex?.error || null,
      warnings: cachedIndex?.index?.warnings || [],
      pluginCount: cachedIndex?.index?.plugins.length || 0
    }
  }

  /** @returns {Promise<ReturnType<PluginRepositoryManager['toRepositoryJSON']>[]>} repositories with their cached state, without fetching */
  async getRepositoriesJSON() {
    const repositories = await this.getRepositories()
    return repositories.map((repo) => this.toRepositoryJSON(repo, this.indexCache.get(repo.id)))
  }

  /**
   * Who can update an installed plugin: only the repository it was installed from
   *
   * @param {import('./PluginManager').PluginEntry|null} installed
   * @param {PluginRepository} repository
   * @returns {string|null} why the plugin cannot be installed from this repository
   */
  getInstallConflict(installed, repository) {
    if (!installed) return null
    if (installed.isDev) return 'A plugin with this id is in the development plugins folder'
    const source = installed.instance?.source
    if (source?.type === 'repository' && !isSameRepository(source, repository)) {
      return `Installed from the repository "${source.repositoryName}". Uninstall it to install it from this repository.`
    }
    return null
  }

  /**
   * @param {PluginRepository} repository
   * @param {RepositoryPlugin} plugin
   */
  toCatalogPlugin(repository, plugin) {
    const installed = PluginManager.getPlugin(plugin.id)
    const releases = plugin.releases.map((release) => ({
      ...release,
      downloadUrl: redactUrlQuery(release.downloadUrl),
      incompatibility: getReleaseIncompatibility(release),
      // 1 newer than the installed version, 0 the same, -1 older, null when not installed
      installedComparison: installed ? semver.compare(release.version, installed.manifest.version) : null
    }))
    const latestRelease = releases.find((release) => !release.incompatibility) || null
    const installConflict = this.getInstallConflict(installed, repository)
    const source = installed?.instance?.source || null
    const isFromThisRepository = source?.type === 'repository' && isSameRepository(source, repository)
    return {
      repositoryId: repository.id,
      id: plugin.id,
      name: plugin.name,
      owner: plugin.owner,
      description: plugin.description,
      repositoryUrl: plugin.repositoryUrl,
      documentationUrl: plugin.documentationUrl,
      signingKey: plugin.publicKey ? { publicKey: plugin.publicKey, keyId: getKeyId(plugin.publicKey) } : null,
      releases,
      latestVersion: latestRelease?.version || null,
      installed: installed
        ? {
            version: installed.manifest.version,
            status: installed.status,
            isFromThisRepository
          }
        : null,
      installConflict,
      updateAvailable: !!installed && !installConflict && !!latestRelease && semver.gt(latestRelease.version, installed.manifest.version)
    }
  }

  /**
   * Plugins in all repositories
   *
   * @param {Object} [options]
   * @param {boolean} [options.refresh] fetch all repository indexes again
   */
  async getCatalog({ refresh = false } = {}) {
    const repositories = await this.getRepositories()
    const cachedIndexes = await Promise.all(repositories.map((repo) => this.getIndex(repo, { force: refresh })))
    const plugins = []
    repositories.forEach((repository, index) => {
      for (const plugin of cachedIndexes[index].index?.plugins || []) {
        plugins.push(this.toCatalogPlugin(repository, plugin))
      }
    })
    return {
      repositories: repositories.map((repo, index) => this.toRepositoryJSON(repo, cachedIndexes[index])),
      plugins
    }
  }

  /**
   * Download a file, stopping at maxBytes
   *
   * @param {string} url
   * @param {string} filePath
   * @returns {Promise<string>} sha256 of the file, hex
   * @throws {Error}
   */
  async downloadFile(url, filePath) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.downloadTimeoutMs)
    try {
      let response = null
      try {
        response = await getWithRedirects(
          url,
          {
            responseType: 'stream',
            timeout: this.indexTimeoutMs,
            headers: this.requestHeaders,
            signal: controller.signal
          },
          'The download redirected from https to http'
        )
      } catch (error) {
        if (error instanceof InsecureRedirectError) throw error
        throw new Error(`Could not download the plugin: ${describeRequestError(error)}`)
      }

      const hash = crypto.createHash('sha256')
      let bytes = 0
      await new Promise((resolve, reject) => {
        const output = fs.createWriteStream(filePath)
        const fail = (error) => {
          response.data.destroy()
          output.destroy()
          reject(error)
        }
        response.data.on('data', (chunk) => {
          bytes += chunk.length
          if (bytes > this.downloadMaxBytes) {
            return fail(new Error(`The plugin download is bigger than ${Math.round(this.downloadMaxBytes / 1024 / 1024)} MB`))
          }
          hash.update(chunk)
        })
        response.data.on('error', (error) => fail(new Error(`The plugin download failed: ${controller.signal.aborted ? 'it took too long' : error.message}`)))
        output.on('error', fail)
        output.on('finish', resolve)
        response.data.pipe(output)
      })
      return hash.digest('hex')
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Extract a plugin zip, checking the number and size of its files first.
   * The sizes in a zip are only what its maker wrote there, and node-stream-zip does not check them for entries
   * with a data descriptor, so the bytes are counted while they are written: a small zip that unpacks to far
   * more than it says must not fill the disk.
   *
   * @param {string} zipPath
   * @param {string} outputPath
   * @param {string} [what] what the zip is, for error messages
   * @throws {Error}
   */
  async extractZip(zipPath, outputPath, what = 'The plugin download') {
    // getZipEntryPath checks the names: node-stream-zip refuses every name with a backslash
    const zip = new StreamZip.async({ file: zipPath, skipEntryNameValidation: true })
    try {
      const entries = Object.values(await zip.entries())
      if (entries.length > ZIP_MAX_ENTRIES) throw new Error(`it has more than ${ZIP_MAX_ENTRIES} files`)
      const uncompressedBytes = entries.reduce((total, entry) => total + (entry.isDirectory ? 0 : entry.size), 0)
      if (uncompressedBytes > ZIP_MAX_UNCOMPRESSED_BYTES) {
        throw new Error(`its files are bigger than ${Math.round(ZIP_MAX_UNCOMPRESSED_BYTES / 1024 / 1024)} MB`)
      }
      // All names are checked before anything is written
      const entryPaths = new Map(entries.map((entry) => [entry, getZipEntryPath(entry.name)]))
      for (const entry of entries) {
        const entryPath = Path.join(outputPath, entryPaths.get(entry))
        if (entry.isDirectory) {
          await fs.ensureDir(entryPath)
          continue
        }
        await fs.ensureDir(Path.dirname(entryPath))
        let bytes = 0
        const checkSize = new Transform({
          transform(chunk, encoding, callback) {
            bytes += chunk.length
            if (bytes > entry.size) callback(new Error(`"${entry.name}" is bigger than the zip says`))
            else callback(null, chunk)
          }
        })
        await pipeline(await zip.stream(entry), checkSize, fs.createWriteStream(entryPath))
        if (bytes !== entry.size) throw new Error(`"${entry.name}" is smaller than the zip says`)
      }
    } catch (error) {
      throw new Error(`${what} is not a usable zip file: ${error.message}`)
    } finally {
      await zip.close().catch(() => {})
    }
  }

  /**
   * The folder with manifest.json: the root of the zip, or its only folder
   *
   * @param {string} extractedPath
   * @param {string} [what] what the zip is, for error messages
   * @returns {Promise<string>}
   * @throws {Error}
   */
  async findPluginRoot(extractedPath, what = 'The plugin download') {
    if (await fs.pathExists(Path.join(extractedPath, 'manifest.json'))) return extractedPath
    const names = (await fs.readdir(extractedPath)).filter((name) => name !== '__MACOSX')
    if (names.length === 1) {
      const folderPath = Path.join(extractedPath, names[0])
      const stat = await fs.stat(folderPath)
      if (stat.isDirectory() && (await fs.pathExists(Path.join(folderPath, 'manifest.json')))) return folderPath
    }
    throw new Error(`${what} has no manifest.json at the top of the zip or in its only folder`)
  }

  /**
   * Download a plugin release from a repository, check it and install it.
   *
   * @param {Object} options
   * @param {string} options.repositoryId
   * @param {string} options.pluginId
   * @param {string} [options.version] Defaults to the newest release that can run on this server
   * @returns {Promise<{ plugin: import('./PluginManager').PluginEntry, message: string|null }>}
   * @throws {PluginManager.PluginError}
   */
  async installPlugin({ repositoryId, pluginId, version = null, permissions = null }) {
    const { PluginError } = PluginManager
    if (!PluginManager.enabled || !PluginManager.pluginsPath) throw new PluginError(400, 'Plugins are not enabled')
    if (PluginManager.loadError) throw new PluginError(400, PluginManager.loadError)
    if (typeof pluginId !== 'string' || typeof repositoryId !== 'string') throw new PluginError(400, 'repositoryId and pluginId are required')
    if (version !== null && typeof version !== 'string') throw new PluginError(400, 'version must be a string')

    const repository = (await this.getRepositories()).find((repo) => repo.id === repositoryId)
    if (!repository) throw new PluginError(404, 'Repository not found')

    // Install from the index as it is now
    const { index, error } = await this.getIndex(repository, { force: true })
    if (error) throw new PluginError(400, error)
    const repoPlugin = index.plugins.find((plugin) => plugin.id === pluginId.toLowerCase())
    if (!repoPlugin) throw new PluginError(404, 'The repository does not have this plugin')

    const release = version ? repoPlugin.releases.find((r) => r.version === version) : repoPlugin.releases.find((r) => !getReleaseIncompatibility(r))
    if (!release) throw new PluginError(404, version ? `The repository does not have version ${version} of "${repoPlugin.name}"` : `No release of "${repoPlugin.name}" can run on this server`)
    const incompatibility = getReleaseIncompatibility(release)
    if (incompatibility) throw new PluginError(400, incompatibility)

    const checkExisting = (installed) => {
      const conflict = this.getInstallConflict(installed, repository)
      if (conflict) throw new PluginError(409, conflict)
    }
    checkExisting(PluginManager.getPlugin(repoPlugin.id))

    Logger.info(`[PluginRepositoryManager] Downloading "${repoPlugin.name}" v${release.version} from "${redactUrlQuery(release.downloadUrl)}"`)
    const zipPath = PluginManager.getTempDownloadPath()
    let extractedPath = null
    try {
      let pluginRoot = null
      try {
        const sha256 = await this.downloadFile(release.downloadUrl, zipPath)
        if (sha256 !== release.sha256) {
          throw new Error(`The download does not match the sha256 checksum in the repository index. Expected ${release.sha256}, got ${sha256}.`)
        }
        extractedPath = await PluginManager.createTempFolder()
        await this.extractZip(zipPath, extractedPath)
        pluginRoot = await this.findPluginRoot(extractedPath)
        const manifest = await PluginManager.readManifest(pluginRoot)
        if (manifest.id !== repoPlugin.id) throw new Error(`The plugin's manifest.json has id "${manifest.id}", but the repository index says "${repoPlugin.id}"`)
        if (manifest.version !== release.version) throw new Error(`The plugin's manifest.json has version "${manifest.version}", but the repository index says "${release.version}"`)
      } catch (error) {
        Logger.error(`[PluginRepositoryManager] Failed to install "${repoPlugin.name}" v${release.version}: ${error.message}`)
        throw new PluginError(400, error.message)
      }

      /** @type {import('../models/Plugin').PluginSource} */
      const source = {
        type: 'repository',
        repositoryId: repository.id,
        repositoryUrl: repository.url,
        repositoryName: index.name,
        version: release.version,
        downloadUrl: redactUrlQuery(release.downloadUrl),
        sha256: release.sha256,
        installedAt: Date.now()
      }
      // The permissions the root user saw in the catalog are approved. A plugin that needs more waits for approval.
      const permissionErrors = []
      const approvedPermissions = permissions ? validatePermissions(permissions, 1, permissionErrors) : null
      return await PluginManager.installPluginFromFolder(pluginRoot, { source, checkExisting, approvedPermissions: permissionErrors.length ? null : approvedPermissions, expectedKey: repoPlugin.publicKey })
    } finally {
      await fs.remove(zipPath).catch(() => {})
      if (extractedPath) await fs.remove(extractedPath).catch(() => {})
    }
  }
}

module.exports = new PluginRepositoryManager()
module.exports.parseRepositoryIndex = parseRepositoryIndex
module.exports.validateRepositoryUrl = validateRepositoryUrl
module.exports.getReleaseIncompatibility = getReleaseIncompatibility
