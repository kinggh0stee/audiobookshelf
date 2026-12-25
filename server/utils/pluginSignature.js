const Path = require('path')
const crypto = require('crypto')
const fs = require('../libs/fsExtra')
const { SIGNATURE_FILENAME } = require('./pluginFiles')

/**
 * Plugin signatures.
 *
 * A plugin author signs a release with an Ed25519 key. The signature covers the plugin's id, its version and
 * the hash of its files (utils/pluginFiles.hashPluginFolderWithContent, without signature.json), so it is
 * the same for a plugin installed from a repository, a zip file or a link.
 * signature.json, at the top of the plugin folder: { "version": 1, "publicKey": "<base64>", "signature": "<base64>" }
 * The public key is the raw 32-byte Ed25519 key, base64 encoded.
 */

const SIGNATURE_FORMAT_VERSION = 1
const SIGNATURE_FILE_MAX_BYTES = 16 * 1024
/** DER prefix of an Ed25519 public key in SubjectPublicKeyInfo form, followed by the 32-byte key */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')
const BASE64_REGEX = /^[A-Za-z0-9+/]+={0,2}$/

/**
 * @typedef PluginSignature
 * @property {'unsigned'|'valid'|'invalid'} status
 * @property {string|null} publicKey base64 raw Ed25519 key, when the signature file names one
 * @property {string|null} keyId short fingerprint of publicKey, see getKeyId
 * @property {string|null} error why the signature is invalid
 */

/**
 * @param {*} value
 * @returns {Buffer|null} the 32 key bytes of a base64 Ed25519 public key
 */
function decodePublicKey(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!BASE64_REGEX.test(trimmed)) return null
  const bytes = Buffer.from(trimmed, 'base64')
  return bytes.length === 32 ? bytes : null
}

/**
 * @param {*} value base64 Ed25519 public key, as written by an author
 * @returns {string|null} the key in canonical base64, or null when it is not a valid Ed25519 public key
 */
function normalizePublicKey(value) {
  const bytes = decodePublicKey(value)
  if (!bytes) return null
  try {
    crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: 'der', type: 'spki' })
  } catch {
    return null
  }
  return bytes.toString('base64')
}

/**
 * @param {string} publicKey base64 Ed25519 public key
 * @returns {string} short fingerprint to show people: the first 16 hex digits of the key's sha256, in groups of 4
 */
function getKeyId(publicKey) {
  const bytes = decodePublicKey(publicKey) || Buffer.from(String(publicKey))
  const hex = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  return hex.match(/.{4}/g).join(' ')
}

/**
 * @param {Object} release
 * @param {string} release.id plugin id
 * @param {string} release.version plugin version
 * @param {string} release.contentHash hash of the plugin files without signature.json
 * @returns {Buffer} the bytes that are signed
 */
function getSignedMessage({ id, version, contentHash }) {
  return Buffer.from(`audiobookshelf-plugin-signature\nformat: ${SIGNATURE_FORMAT_VERSION}\nid: ${String(id).toLowerCase()}\nversion: ${version}\nfiles: ${contentHash}\n`, 'utf8')
}

/**
 * @param {Object} release see getSignedMessage
 * @param {crypto.KeyObject|string} privateKey Ed25519 private key, a KeyObject or PEM
 * @returns {{ version: number, publicKey: string, signature: string }} contents of signature.json
 */
function signRelease(release, privateKey) {
  const keyObject = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey
  if (keyObject.asymmetricKeyType !== 'ed25519') throw new Error('The signing key must be an Ed25519 private key')
  const publicKeyDer = crypto.createPublicKey(keyObject).export({ format: 'der', type: 'spki' })
  return {
    version: SIGNATURE_FORMAT_VERSION,
    publicKey: publicKeyDer.subarray(ED25519_SPKI_PREFIX.length).toString('base64'),
    signature: crypto.sign(null, getSignedMessage(release), keyObject).toString('base64')
  }
}

/**
 * Check the signature of a plugin folder
 *
 * @param {string} folderPath
 * @param {Object} release
 * @param {string} release.id plugin id from manifest.json
 * @param {string} release.version plugin version from manifest.json
 * @param {string} release.contentHash from hashPluginFolderWithContent
 * @param {boolean} release.hasSignatureFile from hashPluginFolderWithContent
 * @returns {Promise<PluginSignature>}
 */
async function verifyPluginSignature(folderPath, { id, version, contentHash, hasSignatureFile }) {
  if (!hasSignatureFile) return { status: 'unsigned', publicKey: null, keyId: null, error: null }
  const invalid = (error, publicKey = null) => ({ status: 'invalid', publicKey, keyId: publicKey ? getKeyId(publicKey) : null, error })

  let json = null
  try {
    const filePath = Path.join(folderPath, SIGNATURE_FILENAME)
    const stat = await fs.stat(filePath)
    if (stat.size > SIGNATURE_FILE_MAX_BYTES) return invalid(`${SIGNATURE_FILENAME} is bigger than ${SIGNATURE_FILE_MAX_BYTES / 1024} KB`)
    json = JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch (error) {
    return invalid(`${SIGNATURE_FILENAME} cannot be read: ${error.message}`)
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return invalid(`${SIGNATURE_FILENAME} must be a JSON object`)
  if (json.version !== SIGNATURE_FORMAT_VERSION) return invalid(`${SIGNATURE_FILENAME} has an unknown "version". This server reads version ${SIGNATURE_FORMAT_VERSION}.`)
  const publicKey = normalizePublicKey(json.publicKey)
  if (!publicKey) return invalid(`${SIGNATURE_FILENAME} has no valid "publicKey" (a base64 Ed25519 public key)`)
  if (typeof json.signature !== 'string' || !BASE64_REGEX.test(json.signature)) return invalid(`${SIGNATURE_FILENAME} has no valid "signature"`, publicKey)
  const signature = Buffer.from(json.signature, 'base64')
  if (signature.length !== 64) return invalid(`${SIGNATURE_FILENAME} has no valid "signature"`, publicKey)

  const keyObject = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, 'base64')]), format: 'der', type: 'spki' })
  const isValid = crypto.verify(null, getSignedMessage({ id, version, contentHash }), keyObject, signature)
  if (!isValid) return invalid('The signature does not match the plugin files, its id or its version. The files may have been changed after the plugin was signed.', publicKey)
  return { status: 'valid', publicKey, keyId: getKeyId(publicKey), error: null }
}

/**
 * @typedef SignatureRules
 * @property {string|null} [pinnedKey] key that signed the installed version, see models/Plugin.signingKey
 * @property {string|null} [expectedKey] key the repository index lists for the plugin
 * @property {boolean} [requireSignatures] only accept plugins signed with a trusted key or the pinned key
 * @property {string[]} [trustedKeys] public keys the root user trusts
 */

/**
 * Why a plugin with this signature cannot be installed or approved
 *
 * @param {PluginSignature} signature
 * @param {SignatureRules} rules
 * @returns {string|null} the reason, or null when it can
 */
function getSignatureRefusal(signature, { pinnedKey = null, expectedKey = null, requireSignatures = false, trustedKeys = [] } = {}) {
  if (signature.status === 'invalid') return `The plugin's signature is not valid: ${signature.error}`
  const isSigned = signature.status === 'valid'

  if (expectedKey) {
    if (!isSigned) return `The repository lists signing key ${getKeyId(expectedKey)} for this plugin, but this release is not signed.`
    if (signature.publicKey !== expectedKey) return `This release is signed with key ${signature.keyId}, but the repository lists key ${getKeyId(expectedKey)} for this plugin.`
  }
  if (pinnedKey) {
    if (!isSigned) return `The installed version of this plugin was signed with key ${getKeyId(pinnedKey)}, but this version is not signed.`
    if (signature.publicKey !== pinnedKey && !trustedKeys.includes(signature.publicKey)) {
      return `The installed version of this plugin was signed with key ${getKeyId(pinnedKey)}, but this version is signed with key ${signature.keyId}. To accept the new key, add it to the trusted keys first.`
    }
  }
  if (requireSignatures) {
    if (!isSigned) return 'Plugins must be signed on this server, and this plugin is not signed.'
    // Anyone can make a key and sign with it, so a signature only counts when the root user knows the key.
    // A key the repository lists does not count: whoever controls the repository chooses it.
    if (signature.publicKey !== pinnedKey && !trustedKeys.includes(signature.publicKey)) {
      return `Plugins must be signed with a trusted key on this server, and this plugin is signed with key ${signature.keyId}, which is not trusted. Check with the author that the key is theirs, then add it to the trusted keys.`
    }
  }
  return null
}

module.exports = {
  SIGNATURE_FORMAT_VERSION,
  SIGNATURE_FILENAME,
  normalizePublicKey,
  getKeyId,
  getSignedMessage,
  signRelease,
  verifyPluginSignature,
  getSignatureRefusal
}
