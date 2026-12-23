const fs = require('fs/promises')

// Windows only lets an admin, or a user with Developer Mode on, create symlinks

/**
 * Link a folder. On Windows this is a junction, which needs no rights and which Node.js reads as a symlink.
 * Other systems ignore the type.
 *
 * @param {string} target
 * @param {string} path
 * @returns {Promise<void>}
 */
function symlinkFolder(target, path) {
  return fs.symlink(target, path, 'junction')
}

/**
 * Link a file. Windows has no junctions for files.
 *
 * @param {string} target
 * @param {string} path
 * @returns {Promise<boolean>} false when Windows refused the link, so the test can skip what needs it
 */
async function symlinkFile(target, path) {
  try {
    await fs.symlink(target, path, 'file')
    return true
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return false
    throw error
  }
}

module.exports = { symlinkFolder, symlinkFile }
