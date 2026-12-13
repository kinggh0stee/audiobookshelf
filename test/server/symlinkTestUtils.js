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

module.exports = { symlinkFolder }
