#!/usr/bin/env node
/**
 * Sign Audiobookshelf plugin releases.
 *
 *   node sign-plugin.js keygen [--out signing-key.pem]       create a signing key
 *   node sign-plugin.js sign <plugin-folder> [--key signing-key.pem]
 *   node sign-plugin.js verify <plugin-folder> [--public-key <base64>]
 *
 * "sign" writes signature.json at the top of the plugin folder. Sign the folder after the last change
 * to its files, then zip it. The signature covers the plugin's id, its version and all its files
 * except signature.json, so changing any file, including manifest.json, needs a new signature.
 * Keep the private key secret, out of the plugin folder and out of version control.
 * Needs Node.js 18 or newer, and no packages.
 */

const crypto = require('crypto')
const fs = require('fs')
const Path = require('path')

const SIGNATURE_FILENAME = 'signature.json'
const SIGNATURE_FORMAT_VERSION = 1
const DEFAULT_KEY_PATH = 'signing-key.pem'
/** DER prefix of an Ed25519 public key in SubjectPublicKeyInfo form, followed by the 32-byte key */
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

/**
 * @param {string} filePath
 * @returns {string} sha256 of the file, hex
 */
function hashFile(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

/**
 * The hash the server checks the signature against: for every file in the folder except signature.json at the top,
 * in sorted order, "<path relative to the folder, with />\0<sha256 of the file>\n". Symlinks are followed and
 * folders named ".git" are skipped, as the server does.
 *
 * @param {string} folderPath
 * @returns {string} hex sha256
 */
function hashPluginContent(folderPath) {
  const hash = crypto.createHash('sha256')
  const ancestors = new Set()
  const walk = (dirPath, relDir) => {
    const realDirPath = fs.realpathSync(dirPath)
    if (ancestors.has(realDirPath)) throw new Error(`Symlink loop at "${relDir}"`)
    ancestors.add(realDirPath)
    for (const name of fs.readdirSync(dirPath).sort()) {
      const absPath = Path.join(dirPath, name)
      const relPath = relDir ? `${relDir}/${name}` : name
      const stat = fs.statSync(absPath)
      if (stat.isDirectory()) {
        if (name !== '.git') walk(absPath, relPath)
      } else if (stat.isFile() && relPath !== SIGNATURE_FILENAME) {
        hash.update(`${relPath}\0${hashFile(absPath)}\n`)
      }
    }
    ancestors.delete(realDirPath)
  }
  walk(folderPath, '')
  return hash.digest('hex')
}

/**
 * @param {{ id: string, version: string, contentHash: string }} release
 * @returns {Buffer} the bytes that are signed
 */
function getSignedMessage({ id, version, contentHash }) {
  return Buffer.from(`audiobookshelf-plugin-signature\nformat: ${SIGNATURE_FORMAT_VERSION}\nid: ${String(id).toLowerCase()}\nversion: ${version}\nfiles: ${contentHash}\n`, 'utf8')
}

/**
 * @param {crypto.KeyObject} publicKey
 * @returns {string} the raw 32-byte key, base64
 */
const toBase64PublicKey = (publicKey) => publicKey.export({ format: 'der', type: 'spki' }).subarray(ED25519_SPKI_PREFIX.length).toString('base64')

/**
 * @param {string} publicKey base64
 * @returns {string} the key id the server shows: the first 16 hex digits of the key's sha256, in groups of 4
 */
function getKeyId(publicKey) {
  const hex = crypto.createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 16)
  return hex.match(/.{4}/g).join(' ')
}

/**
 * @param {string} folderPath
 * @returns {{ id: string, version: string }}
 */
function readManifest(folderPath) {
  const manifestPath = Path.join(folderPath, 'manifest.json')
  if (!fs.existsSync(manifestPath)) throw new Error(`No manifest.json in ${folderPath}`)
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (typeof manifest.id !== 'string' || typeof manifest.version !== 'string') throw new Error('manifest.json needs an "id" and a "version"')
  return manifest
}

/**
 * Create an Ed25519 signing key
 *
 * @param {string} keyPath where to write the private key (PEM). It must not exist.
 * @returns {{ keyPath: string, publicKey: string, keyId: string }}
 */
function generateKey(keyPath) {
  if (fs.existsSync(keyPath)) throw new Error(`${keyPath} already exists`)
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  fs.writeFileSync(keyPath, privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' })
  const base64 = toBase64PublicKey(publicKey)
  return { keyPath, publicKey: base64, keyId: getKeyId(base64) }
}

/**
 * Sign a plugin folder: write its signature.json
 *
 * @param {string} folderPath
 * @param {string} privateKeyPem
 * @returns {{ id: string, version: string, publicKey: string, keyId: string, contentHash: string }}
 */
function signPlugin(folderPath, privateKeyPem) {
  const manifest = readManifest(folderPath)
  const privateKey = crypto.createPrivateKey(privateKeyPem)
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('The signing key must be an Ed25519 private key. Create one with: node sign-plugin.js keygen')
  const contentHash = hashPluginContent(folderPath)
  const publicKey = toBase64PublicKey(crypto.createPublicKey(privateKey))
  const signature = crypto.sign(null, getSignedMessage({ id: manifest.id, version: manifest.version, contentHash }), privateKey).toString('base64')
  fs.writeFileSync(Path.join(folderPath, SIGNATURE_FILENAME), JSON.stringify({ version: SIGNATURE_FORMAT_VERSION, publicKey, signature }, null, 2) + '\n')
  return { id: manifest.id, version: manifest.version, publicKey, keyId: getKeyId(publicKey), contentHash }
}

/**
 * Check a plugin folder's signature.json, as the server does
 *
 * @param {string} folderPath
 * @param {string|null} [expectedPublicKey] base64 key the signature must be made with
 * @returns {{ ok: boolean, message: string }}
 */
function verifyPlugin(folderPath, expectedPublicKey = null) {
  const manifest = readManifest(folderPath)
  const signaturePath = Path.join(folderPath, SIGNATURE_FILENAME)
  if (!fs.existsSync(signaturePath)) return { ok: false, message: 'The plugin is not signed: it has no signature.json' }
  const json = JSON.parse(fs.readFileSync(signaturePath, 'utf8'))
  if (json.version !== SIGNATURE_FORMAT_VERSION) return { ok: false, message: `signature.json has version ${json.version}, expected ${SIGNATURE_FORMAT_VERSION}` }
  const keyBytes = Buffer.from(String(json.publicKey), 'base64')
  if (keyBytes.length !== 32) return { ok: false, message: 'signature.json has no valid "publicKey"' }
  const publicKey = keyBytes.toString('base64')
  if (expectedPublicKey && Buffer.from(expectedPublicKey, 'base64').toString('base64') !== publicKey) {
    return { ok: false, message: `Signed with key ${getKeyId(publicKey)}, not ${getKeyId(expectedPublicKey)}` }
  }
  const keyObject = crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, keyBytes]), format: 'der', type: 'spki' })
  const message = getSignedMessage({ id: manifest.id, version: manifest.version, contentHash: hashPluginContent(folderPath) })
  const ok = crypto.verify(null, message, keyObject, Buffer.from(String(json.signature), 'base64'))
  return ok ? { ok, message: `Valid signature by key ${getKeyId(publicKey)} for ${manifest.id} v${manifest.version}` } : { ok, message: 'The signature does not match the plugin files, its id or its version. Sign the plugin again after changing it.' }
}

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const args = { command: null, folder: null, key: DEFAULT_KEY_PATH, out: DEFAULT_KEY_PATH, publicKey: null, help: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') args.help = true
    else if (arg === '--key' || arg === '--out' || arg === '--public-key') {
      const value = argv[++i]
      if (!value) throw new Error(`${arg} needs a value`)
      args[{ '--key': 'key', '--out': 'out', '--public-key': 'publicKey' }[arg]] = value
    } else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}`)
    else if (!args.command) args.command = arg
    else if (!args.folder) args.folder = arg
    else throw new Error(`Unexpected argument ${arg}`)
  }
  return args
}

const USAGE = `Sign Audiobookshelf plugin releases.

Usage:
  node sign-plugin.js keygen [--out ${DEFAULT_KEY_PATH}]
  node sign-plugin.js sign <plugin-folder> [--key ${DEFAULT_KEY_PATH}]
  node sign-plugin.js verify <plugin-folder> [--public-key <base64>]`

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
    return
  }
  const needsFolder = args.command === 'sign' || args.command === 'verify'
  if (args.help || !['keygen', 'sign', 'verify'].includes(args.command) || (needsFolder && !args.folder)) {
    console.log(USAGE)
    if (!args.help) process.exitCode = 1
    return
  }

  try {
    if (args.command === 'keygen') {
      const { keyPath, publicKey, keyId } = generateKey(args.out)
      console.log(`Created the private key ${keyPath}. Keep it secret, and out of the plugin folder and version control.

Public key: ${publicKey}
Key id:     ${keyId}

Publish the public key, e.g. in your plugin's README and as "publicKey" in your repository index.`)
    } else if (args.command === 'sign') {
      const result = signPlugin(args.folder, fs.readFileSync(args.key, 'utf8'))
      console.log(`Signed ${result.id} v${result.version} with key ${result.keyId}. Wrote ${Path.join(args.folder, SIGNATURE_FILENAME)}.`)
    } else {
      const { ok, message } = verifyPlugin(args.folder, args.publicKey)
      console.log(message)
      if (!ok) process.exitCode = 1
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

if (require.main === module) main()

module.exports = { generateKey, signPlugin, verifyPlugin, hashPluginContent, getKeyId, parseArgs }
