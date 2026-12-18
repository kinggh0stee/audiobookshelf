const { expect } = require('chai')
const os = require('os')
const Path = require('path')
const fs = require('fs/promises')

const Watcher = require('../../../server/libs/watcher/watcher')

describe('watcher', () => {
  let dir = null
  let watcher = null

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-watcher-')))
    await fs.writeFile(Path.join(dir, 'index.js'), 'a')
  })

  afterEach(async () => {
    watcher?.close()
    watcher = null
    await fs.rm(dir, { recursive: true, force: true })
  })

  // Node 24 added an "ignore" option to fs.watch, which calls it with paths relative to the folder
  it('should call ignore with absolute paths only, and report changes to files it does not ignore', async function () {
    this.timeout(10000)
    const ignoreCalls = []
    watcher = new Watcher(dir, {
      ignoreInitial: true,
      persistent: false,
      recursive: true,
      ignore: (targetPath) => {
        ignoreCalls.push(targetPath)
        return Path.basename(targetPath).startsWith('.')
      }
    })
    await new Promise((resolve) => watcher.once('ready', resolve))

    const events = []
    const changed = new Promise((resolve) =>
      watcher.on('all', (event, targetPath) => {
        events.push(targetPath)
        if (targetPath === Path.join(dir, 'index.js')) resolve()
      })
    )
    await fs.writeFile(Path.join(dir, '.hidden'), 'x')
    await fs.writeFile(Path.join(dir, 'index.js'), 'bb')
    await changed

    expect(ignoreCalls.filter((targetPath) => !Path.isAbsolute(targetPath))).to.deep.equal([])
    expect(events).to.not.include(Path.join(dir, '.hidden'))
  })
})
