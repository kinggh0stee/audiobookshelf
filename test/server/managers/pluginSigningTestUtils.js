const crypto = require('crypto')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')

const { hashPluginFolderWithContent, SIGNATURE_FILENAME } = require('../../../server/utils/pluginFiles')
const { signRelease } = require('../../../server/utils/pluginSignature')

/**
 * @returns {{ privateKey: crypto.KeyObject, publicKey: string }} an Ed25519 key, the public key in base64
 */
function makeSigningKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  return { privateKey, publicKey: publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64') }
}

/**
 * Add a signature.json to plugin files for a zip
 *
 * @param {Object<string, string>} files path in the zip -> content
 * @param {crypto.KeyObject} privateKey
 * @param {string} [folder] folder of the plugin in the zip, e.g. "plugin/"
 * @returns {Promise<Object<string, string>>} the files with signature.json
 */
async function signFiles(files, privateKey, folder = '') {
  const dir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-sign-files-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      const path = Path.join(dir, name.slice(folder.length))
      await fs.mkdir(Path.dirname(path), { recursive: true })
      await fs.writeFile(path, content)
    }
    const manifest = JSON.parse(files[`${folder}manifest.json`])
    const { contentHash } = await hashPluginFolderWithContent(dir)
    return { ...files, [`${folder}${SIGNATURE_FILENAME}`]: JSON.stringify(signRelease({ id: manifest.id, version: manifest.version, contentHash }, privateKey)) }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

module.exports = { makeSigningKey, signFiles }
