const Path = require('path')
const crypto = require('crypto')
const fs = require('../libs/fsExtra')
const { isSameOrSubPath } = require('./fileUtils')

/** A plugin folder with more files than this cannot be approved */
const HASH_MAX_FILES = 20000
/** A plugin folder bigger than this cannot be approved */
const HASH_MAX_BYTES = 512 * 1024 * 1024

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
  return (await hashPluginFolderWithLinks(folderPath, options)).hash
}

/**
 * The hash of hashPluginFolder, and whether the folder has symlinks that lead out of it
 *
 * @param {string} folderPath
 * @param {Object} [options]
 * @param {number} [options.maxFiles]
 * @param {number} [options.maxBytes]
 * @returns {Promise<{ hash: string, outsideLink: string|null }>} hex hash, and the relative path of the first symlink
 * that leads out of the plugin folder
 * @throws when the folder has too many files, is too big or cannot be read
 */
async function hashPluginFolderWithLinks(folderPath, { maxFiles = HASH_MAX_FILES, maxBytes = HASH_MAX_BYTES } = {}) {
  /** @type {{ relPath: string, absPath: string }[]} */
  const files = []
  let totalBytes = 0
  /** Real paths of the folders on the current branch, to stop symlink loops */
  const ancestors = new Set()
  const rootRealPath = await fs.realpath(folderPath)
  /** @type {string|null} */
  let outsideLink = null

  /**
   * @param {string} dirPath
   * @param {string} relDir posix path relative to the plugin folder
   * @param {boolean} inGit in a ".git" folder: only look for symlinks, because git changes these files all the time
   */
  const walk = async (dirPath, relDir, inGit = false) => {
    const realDirPath = await fs.realpath(dirPath)
    if (ancestors.has(realDirPath)) {
      if (inGit) return
      throw new Error(`Symlink loop at "${relDir}"`)
    }
    ancestors.add(realDirPath)

    const names = (await fs.readdir(dirPath)).sort()
    for (const name of names) {
      const absPath = Path.join(dirPath, name)
      const relPath = relDir ? `${relDir}/${name}` : name
      if (!outsideLink && (await fs.lstat(absPath)).isSymbolicLink()) {
        const realPath = await fs.realpath(absPath).catch(() => null)
        if (!realPath || !isSameOrSubPath(rootRealPath, realPath)) outsideLink = relPath
      }
      const stat = await fs.stat(absPath).catch((error) => {
        if (inGit) return null
        throw error
      })
      if (stat?.isDirectory()) {
        await walk(absPath, relPath, inGit || name === '.git')
      } else if (stat?.isFile() && !inGit) {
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
  for (const file of files) {
    folderHash.update(`${file.relPath}\0${await hashFile(file.absPath)}\n`)
  }
  return { hash: folderHash.digest('hex'), outsideLink }
}

/**
 * Remove a plugin's modules from the require cache, so requiring it again loads the files on disk
 *
 * @param {string[]} folderPaths the plugin folder, and its real path if it is a symlink
 */
function clearRequireCache(folderPaths) {
  const prefixes = [...new Set(folderPaths)].map((folderPath) => Path.resolve(folderPath) + Path.sep)
  const removed = new Set()
  for (const key of Object.keys(require.cache)) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      removed.add(require.cache[key])
      delete require.cache[key]
    }
  }
  if (!removed.size) return
  // The module that required the plugin still lists it, which would keep every old version in memory
  for (const cachedModule of Object.values(require.cache)) {
    if (cachedModule?.children?.some((child) => removed.has(child))) {
      cachedModule.children = cachedModule.children.filter((child) => !removed.has(child))
    }
  }
}

module.exports = {
  HASH_MAX_FILES,
  HASH_MAX_BYTES,
  hashFile,
  hashPluginFolder,
  hashPluginFolderWithLinks,
  clearRequireCache
}
