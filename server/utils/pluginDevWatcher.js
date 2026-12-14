const Path = require('path')
const fs = require('../libs/fsExtra')
const Watcher = require('../libs/watcher/watcher')

/** Changes are collected until there are none for this long, e.g. while an editor saves several files */
const DEFAULT_DEBOUNCE_MS = 500
/** start() goes on after this long even if a watcher is not ready */
const READY_TIMEOUT_MS = 10000

/**
 * @param {string} relativePath path in a plugin folder
 * @returns {boolean} changes to the path do not reload the plugin: hidden files and folders, node_modules and backup files ending with ~
 */
function isIgnoredPath(relativePath) {
  if (!relativePath) return false
  const parts = relativePath.split(/[\\/]/)
  return parts.some((part) => part.startsWith('.') || part === 'node_modules') || parts[parts.length - 1].endsWith('~')
}

/**
 * @param {Watcher} watcher
 * @returns {Promise<void>} resolves when the watcher is ready, or after READY_TIMEOUT_MS
 */
function waitForReady(watcher) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, READY_TIMEOUT_MS)
    watcher.once('ready', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * Watches the development plugins folder. Calls onChange with the names of the plugin folders
 * whose files changed, and of plugin folders that were added or removed.
 * Each plugin folder is watched at its real path, so folders that are symlinks are watched too.
 */
class PluginDevWatcher {
  /**
   * @param {string} basePath the development plugins folder
   * @param {(dirnames: string[]) => void} onChange
   * @param {Object} [options]
   * @param {number} [options.debounceMs]
   * @param {(message: string) => void} [options.onError]
   */
  constructor(basePath, onChange, { debounceMs = DEFAULT_DEBOUNCE_MS, onError = () => {} } = {}) {
    this.basePath = basePath
    this.onChange = onChange
    this.debounceMs = debounceMs
    this.onError = onError
    /** @type {Watcher|null} added and removed plugin folders */
    this.baseWatcher = null
    /** @type {Map<string, Watcher>} files in each plugin folder, by folder name */
    this.folderWatchers = new Map()
    /** @type {Set<string>} */
    this.changedDirnames = new Set()
    /** @type {NodeJS.Timeout|null} */
    this.timer = null
    /** Reports run one at a time, so a folder is not watched twice */
    this.flushQueue = Promise.resolve()
    this.closed = false
  }

  /**
   * @param {string} path
   * @param {Object} options
   * @param {(event: string, targetPath: string) => void} onEvent
   * @returns {Watcher}
   */
  createWatcher(path, options, onEvent) {
    // Not persistent: the watchers do not keep the server process running
    const watcher = new Watcher(path, { ignoreInitial: true, persistent: false, ...options })
    watcher.on('all', onEvent)
    watcher.on('error', (error) => this.onError(`Failed to watch "${path}": ${error?.message || error}`))
    return watcher
  }

  /**
   * Start watching. Resolves when the watchers are ready.
   */
  async start() {
    this.baseWatcher = this.createWatcher(this.basePath, { recursive: false }, () => this.schedule())
    await waitForReady(this.baseWatcher)
    // The plugins in the folders are already loaded
    const sync = this.flushQueue.then(() => this.syncFolders())
    this.flushQueue = sync.catch(() => {})
    await sync
  }

  /**
   * @returns {Promise<string[]>} names of the plugin folders: folders, or symlinks to folders, whose names do not start with "."
   */
  async getDirnames() {
    const names = await fs.readdir(this.basePath).catch(() => [])
    const dirnames = []
    for (const name of names) {
      if (name.startsWith('.')) continue
      const stat = await fs.stat(Path.join(this.basePath, name)).catch(() => null)
      if (stat?.isDirectory()) dirnames.push(name)
    }
    return dirnames
  }

  /**
   * Watch plugin folders that were added and stop watching those that were removed
   *
   * @returns {Promise<string[]>} names of the folders that were added or removed
   */
  async syncFolders() {
    const dirnames = await this.getDirnames()
    if (this.closed) return []
    const changed = []
    for (const [dirname, watcher] of this.folderWatchers) {
      if (dirnames.includes(dirname)) continue
      watcher.close()
      this.folderWatchers.delete(dirname)
      changed.push(dirname)
    }
    const readyWaits = []
    for (const dirname of dirnames) {
      if (this.folderWatchers.has(dirname)) continue
      const folderPath = await fs.realpath(Path.join(this.basePath, dirname)).catch(() => null)
      if (!folderPath || this.closed) continue
      const watcher = this.createWatcher(folderPath, { recursive: true, ignore: (targetPath) => isIgnoredPath(Path.relative(folderPath, targetPath)) }, () => {
        this.changedDirnames.add(dirname)
        this.schedule()
      })
      this.folderWatchers.set(dirname, watcher)
      readyWaits.push(waitForReady(watcher))
      changed.push(dirname)
    }
    await Promise.all(readyWaits)
    return changed
  }

  /**
   * Report changes once there are none for debounceMs
   */
  schedule() {
    if (this.closed) return
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.flushQueue = this.flushQueue.then(() => this.flush()).catch((error) => this.onError(`Failed to check the development plugins folder: ${error?.message || error}`))
    }, this.debounceMs)
  }

  async flush() {
    if (this.closed) return
    const addedOrRemoved = await this.syncFolders()
    if (this.closed) return
    for (const dirname of addedOrRemoved) this.changedDirnames.add(dirname)
    if (!this.changedDirnames.size) return
    const dirnames = [...this.changedDirnames].sort()
    this.changedDirnames.clear()
    this.onChange(dirnames)
  }

  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.timer = null
    this.baseWatcher?.close()
    this.baseWatcher = null
    for (const watcher of this.folderWatchers.values()) watcher.close()
    this.folderWatchers.clear()
    this.changedDirnames.clear()
  }
}

module.exports = { PluginDevWatcher, isIgnoredPath }
