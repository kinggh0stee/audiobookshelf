const { expect } = require('chai')
const { isIgnoredPath } = require('../../../server/utils/pluginDevWatcher')

describe('pluginDevWatcher', () => {
  describe('isIgnoredPath', () => {
    it('should not ignore the plugin folder and its files', () => {
      for (const path of ['', 'index.js', 'manifest.json', 'lib/util.js', 'lib\\util.js', 'strings/de.json']) {
        expect(isIgnoredPath(path), path).to.be.false
      }
    })

    it('should ignore hidden files and folders, node_modules and backup files', () => {
      for (const path of ['.git', '.git/HEAD', 'lib/.cache/state.json', 'node_modules', 'node_modules/lib/index.js', 'lib\\node_modules\\a.js', 'index.js~', 'lib/util.js~']) {
        expect(isIgnoredPath(path), path).to.be.true
      }
    })
  })
})
