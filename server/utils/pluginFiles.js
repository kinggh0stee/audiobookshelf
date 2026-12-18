const Path = require('path')
const crypto = require('crypto')
const fs = require('../libs/fsExtra')

/** A plugin folder with more files than this cannot be approved */
const HASH_MAX_FILES = 20000
/** A plugin folder bigger than this cannot be approved */
const HASH_MAX_BYTES = 512 * 1024 * 1024
/** File at the top of a plugin folder with the author's signature, see utils/pluginSignature */
const SIGNATURE_FILENAME = 'signature.json'

/**
 * @param {string} filePath
 * @returns {Promise<string>} sha256 of the file, hex
 */
function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('error', reject)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * Fingerprint of everything in a plugin folder: the sha256 of the sorted list of
 * relative file paths and the sha256 of each file. Admins approve a plugin by this
 * hash, so any change to its files needs a new approval.
 *
 * Symlinks are followed, so the hash covers the code that will run. Folders named
 * ".git" are skipped.
 *
 * @param {string} folderPath
 * @param {Object} [options]
 * @param {number} [options.maxFiles]
 * @param {number} [options.maxBytes]
 * @returns {Promise<string>} hex hash
 * @throws when the folder has too many files, is too big or cannot be read
 */
async function hashPluginFolder(folderPath, options = {}) {
  return (await hashPluginFolderWithContent(folderPath, options)).hash
}

/**
 * The hash of hashPluginFolder, and the same hash without the signature file at the top of the folder.
 * Plugin authors sign the second one, see utils/pluginSignature.
 *
 * @param {string} folderPath
 * @param {Object} [options]
 * @param {number} [options.maxFiles]
 * @param {number} [options.maxBytes]
 * @returns {Promise<{ hash: string, contentHash: string, hasSignatureFile: boolean }>} hex hashes
 * @throws when the folder has too many files, is too big or cannot be read
 */
async function hashPluginFolderWithContent(folderPath, { maxFiles = HASH_MAX_FILES, maxBytes = HASH_MAX_BYTES } = {}) {
  /** @type {{ relPath: string, absPath: string }[]} */
  const files = []
  let totalBytes = 0
  /** Real paths of the folders on the current branch, to stop symlink loops */
  const ancestors = new Set()

  /**
   * @param {string} dirPath
   * @param {string} relDir posix path relative to the plugin folder
   */
  const walk = async (dirPath, relDir) => {
    const realDirPath = await fs.realpath(dirPath)
    if (ancestors.has(realDirPath)) {
      throw new Error(`Symlink loop at "${relDir}"`)
    }
    ancestors.add(realDirPath)

    const names = (await fs.readdir(dirPath)).sort()
    for (const name of names) {
      const absPath = Path.join(dirPath, name)
      const relPath = relDir ? `${relDir}/${name}` : name
      const stat = await fs.stat(absPath)
      if (stat.isDirectory()) {
        if (name === '.git') continue
        await walk(absPath, relPath)
      } else if (stat.isFile()) {
        files.push({ relPath, absPath })
        totalBytes += stat.size
        if (files.length > maxFiles) throw new Error(`The plugin folder has more than ${maxFiles} files`)
        if (totalBytes > maxBytes) throw new Error(`The plugin folder is bigger than ${Math.round(maxBytes / 1024 / 1024)} MB`)
      }
    }

    ancestors.delete(realDirPath)
  }
  await walk(folderPath, '')

  const folderHash = crypto.createHash('sha256')
  const contentHash = crypto.createHash('sha256')
  let hasSignatureFile = false
  for (const file of files) {
    const line = `${file.relPath}\0${await hashFile(file.absPath)}\n`
    folderHash.update(line)
    if (file.relPath === SIGNATURE_FILENAME) hasSignatureFile = true
    else contentHash.update(line)
  }
  return { hash: folderHash.digest('hex'), contentHash: contentHash.digest('hex'), hasSignatureFile }
}

/**
 * Remove a plugin's modules from the require cache, so requiring it again loads the files on disk
 *
 * @param {string[]} folderPaths the plugin folder, and its real path if it is a symlink
 */
function clearRequireCache(folderPaths) {
  const prefixes = [...new Set(folderPaths)].map((folderPath) => Path.resolve(folderPath) + Path.sep)
  for (const key of Object.keys(require.cache)) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      delete require.cache[key]
    }
  }
}

module.exports = {
  SIGNATURE_FILENAME,
  hashPluginFolderWithContent,
  HASH_MAX_FILES,
  HASH_MAX_BYTES,
  hashFile,
  hashPluginFolder,
  clearRequireCache
}
