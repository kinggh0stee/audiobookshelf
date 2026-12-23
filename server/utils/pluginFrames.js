const crypto = require('crypto')
const Path = require('path')
const fs = require('../libs/fsExtra')
const { PLUGIN_UI_FOLDER, isUiFilePath } = require('./pluginManifest')

/**
 * HTML pages of plugins are files in the plugin's "ui" folder, served at
 * /plugin-frames/{plugin id}/{token}/{file} and shown by the web app in a sandboxed iframe.
 *
 * The frame cannot get to the user's session: the files are served with a "sandbox" Content-Security-Policy,
 * so even when opened directly they run with an opaque origin, without the web app's storage or cookies.
 * The policy also blocks network requests ("connect-src 'none'") and loading anything from other sites.
 * The frame talks to the web app with postMessage, and the web app only lets it call the plugin's own routes.
 * A page's own policy cannot stop it from navigating its frame to another site, with data in the URL or to show
 * a fake login there. The policy of the page around the frame can: see getWebAppSecurityPolicy.
 *
 * The token in the URL is signed by the server and names the user and the page, so only users who can open
 * the page can load the files, without the frame needing the user's credentials.
 */

/** How long a frame URL works. Files a page loads later, like images, need it too. */
const FRAME_TOKEN_TTL_SECONDS = 12 * 60 * 60
/** Path of the files the server adds to every frame, like the script that talks to the web app */
const FRAME_SDK_PREFIX = '_abs/'
const FRAME_SDK_FILES = ['frame.js', 'style.css']

/** Files a frame can load, by extension. Everything else is 404. */
const FRAME_CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf'
}

/**
 * Sent with every frame file. "sandbox" without "allow-same-origin" gives the document an opaque origin,
 * also when it is opened outside the web app. "allow-scripts" and "allow-forms" let the page run its own code.
 * Popups, top navigation, modals and downloads stay blocked. Only files of the plugin can be loaded,
 * and fetch, XHR, WebSocket and EventSource are blocked: data comes through the web app. "webrtc" blocks
 * peer connections in browsers that know it; others ignore it.
 * "allow-forms" does not let a page send forms ("form-action" blocks that), but without it scripts get no submit events.
 */
const FRAME_CONTENT_SECURITY_POLICY = [
  'sandbox allow-scripts allow-forms',
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'none'",
  "webrtc 'block'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'"
].join('; ')

/**
 * Frames in the web app can only show the server's own pages and documents the web app makes itself (the ebook
 * reader uses blob: URLs). Browsers check this for every navigation of a frame, also when the page in the frame
 * starts it, and for redirects.
 */
const WEB_APP_FRAME_SRC = "frame-src 'self' blob: data:"

/**
 * The Content-Security-Policy header of the web app and everything else the server sends, except plugin frames
 *
 * @param {Object} options
 * @param {boolean} options.allowIframe server setting: other sites can show the web app in a frame
 * @param {boolean} options.pluginsEnabled
 * @returns {string|null} null for no header
 */
function getWebAppSecurityPolicy({ allowIframe, pluginsEnabled }) {
  const directives = []
  // Prevent clickjacking by disallowing iframes
  if (!allowIframe) directives.push("frame-ancestors 'self'")
  if (pluginsEnabled) directives.push(WEB_APP_FRAME_SRC)
  return directives.join('; ') || null
}

const FRAME_HEADERS = {
  'Content-Security-Policy': FRAME_CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  // The sandboxed page has an opaque origin, so "same-origin" would block its own scripts and styles.
  // The files are protected by the token in the URL instead.
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Cache-Control': 'private, no-cache'
}

/**
 * @param {string} secret the server's token secret
 * @returns {Buffer} a key used only for frame tokens
 */
function getFrameKey(secret) {
  return crypto.createHmac('sha256', String(secret)).update('audiobookshelf plugin frames').digest()
}

/**
 * @param {Buffer} key
 * @param {string} pluginId
 * @param {string} payload
 */
function sign(key, pluginId, payload) {
  return crypto.createHmac('sha256', key).update(`${pluginId}.${payload}`).digest('base64url')
}

/**
 * @param {Object} options
 * @param {string} options.secret the server's token secret
 * @param {string} options.pluginId
 * @param {string} options.pageName
 * @param {string} options.userId
 * @param {number} [options.now] ms
 * @returns {string} a token for the URL of the page's files
 */
function createFrameToken({ secret, pluginId, pageName, userId, now = Date.now() }) {
  const expiresAt = Math.floor(now / 1000) + FRAME_TOKEN_TTL_SECONDS
  const payload = Buffer.from(JSON.stringify({ u: userId, p: pageName, e: expiresAt })).toString('base64url')
  return `${payload}.${sign(getFrameKey(secret), pluginId, payload)}`
}

/**
 * @param {Object} options
 * @param {string} options.secret
 * @param {string} options.pluginId
 * @param {*} options.token
 * @param {number} [options.now] ms
 * @returns {{ userId: string, pageName: string }|null} null when the token is invalid, for another plugin, or expired
 */
function verifyFrameToken({ secret, pluginId, token, now = Date.now() }) {
  if (typeof token !== 'string' || token.length > 1000) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [payload, signature] = parts
  const expected = Buffer.from(sign(getFrameKey(secret), pluginId, payload))
  const given = Buffer.from(signature)
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null
  let data
  try {
    data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!data || typeof data.u !== 'string' || typeof data.p !== 'string' || !Number.isInteger(data.e)) return null
  if (data.e * 1000 <= now) return null
  return { userId: data.u, pageName: data.p }
}

/**
 * @param {string} pluginPath
 * @returns {string} the plugin's "ui" folder
 */
function getUiFolder(pluginPath) {
  return Path.join(pluginPath, PLUGIN_UI_FOLDER)
}

/**
 * Find a file in a plugin's "ui" folder. Paths with ".." or hidden segments, files outside the folder
 * (also through symlinks, or when "ui" is a symlink out of the plugin folder), folders and files of types frames cannot load are not found.
 *
 * @param {string} pluginPath
 * @param {*} filePath relative to the "ui" folder
 * @returns {Promise<{ path: string, contentType: string }|null>}
 */
async function resolveUiFile(pluginPath, filePath) {
  if (!isUiFilePath(filePath)) return null
  const contentType = FRAME_CONTENT_TYPES[Path.extname(filePath).toLowerCase()]
  if (!contentType) return null
  const uiFolder = getUiFolder(pluginPath)
  try {
    const [pluginRealPath, uiRealPath, fileRealPath] = await Promise.all([fs.realpath(pluginPath), fs.realpath(uiFolder), fs.realpath(Path.join(uiFolder, filePath))])
    // The "ui" folder can be a symlink too
    if (!uiRealPath.startsWith(pluginRealPath + Path.sep) || !fileRealPath.startsWith(uiRealPath + Path.sep)) return null
    const stat = await fs.stat(fileRealPath)
    if (!stat.isFile()) return null
    return { path: fileRealPath, contentType }
  } catch {
    return null
  }
}

/** The files the server adds to every frame, in the server's own folder so they do not depend on the web client */
const FRAME_SDK_FOLDER = 'server/plugin-frame'

/**
 * @param {string} appRoot
 * @param {string} filePath e.g. "_abs/frame.js"
 * @returns {Promise<{ path: string, contentType: string }|null>} a file the server adds to every frame
 */
async function resolveSdkFile(appRoot, filePath) {
  if (!filePath.startsWith(FRAME_SDK_PREFIX)) return null
  const name = filePath.slice(FRAME_SDK_PREFIX.length)
  if (!FRAME_SDK_FILES.includes(name)) return null
  const path = Path.join(appRoot, FRAME_SDK_FOLDER, name)
  if (!(await fs.pathExists(path))) return null
  return { path, contentType: FRAME_CONTENT_TYPES[Path.extname(name)] }
}

/**
 * @param {Object} options
 * @param {boolean} options.allowIframe server setting: other sites can show the web app in a frame
 * @returns {Object<string, string>} the headers of a frame file
 */
function getFrameHeaders({ allowIframe }) {
  if (!allowIframe) return FRAME_HEADERS
  // "frame-ancestors" checks every page around the frame, also the site that shows the web app
  return { ...FRAME_HEADERS, 'Content-Security-Policy': FRAME_CONTENT_SECURITY_POLICY.replace("; frame-ancestors 'self'", '') }
}

module.exports = {
  FRAME_TOKEN_TTL_SECONDS,
  FRAME_SDK_PREFIX,
  FRAME_CONTENT_SECURITY_POLICY,
  getFrameHeaders,
  getWebAppSecurityPolicy,
  createFrameToken,
  verifyFrameToken,
  getUiFolder,
  resolveUiFile,
  resolveSdkFile
}
