#!/usr/bin/env node
/**
 * Create a new Audiobookshelf plugin from the starter template.
 *
 *   node create-plugin.js <folder> [--name "My Plugin"]
 *
 * The new plugin gets its own id, and a copy of the plugin SDK in its "sdk" folder: types for the
 * plugin API, a JSON schema for manifest.json, and the test kit. Its tests run with `node --test`.
 * Needs Node.js 18 or newer, and no packages.
 */

const crypto = require('crypto')
const fs = require('fs')
const Path = require('path')

const STARTER_PATH = Path.join(__dirname, 'starter-plugin')
const SDK_PATH = Path.join(__dirname, 'sdk')
const SDK_FILES = ['audiobookshelf-plugin.d.ts', 'manifest.schema.json', 'plugin-test-kit.js']

/**
 * @param {string} path
 * @returns {string} the path with "/" separators, for paths in code
 */
const toPosix = (path) => path.split(Path.sep).join('/')

/**
 * @param {string} folderName
 * @returns {string} a name for package.json
 */
function toPackageName(folderName) {
  const name = folderName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[._-]+|[-._]+$/g, '')
  return name || 'audiobookshelf-plugin'
}

/**
 * @param {string} folderName
 * @returns {string} a display name, e.g. "My Plugin" for "my-plugin"
 */
function toDisplayName(folderName) {
  const words = folderName.split(/[^A-Za-z0-9]+/).filter(Boolean)
  return words.length ? words.map((word) => word[0].toUpperCase() + word.slice(1)).join(' ') : 'My Plugin'
}

/**
 * @param {string[]} args command line arguments
 * @returns {{ folder: string|null, name: string|null, help: boolean }}
 */
function parseArgs(args) {
  const result = { folder: null, name: null, help: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--help' || arg === '-h') result.help = true
    else if (arg === '--name') result.name = args[++i] ?? null
    else if (arg.startsWith('--name=')) result.name = arg.slice('--name='.length)
    else if (arg.startsWith('-')) throw new Error(`Unknown option ${arg}`)
    else if (!result.folder) result.folder = arg
    else throw new Error(`Unexpected argument ${arg}`)
  }
  return result
}

/**
 * List the files of a folder, recursively
 *
 * @param {string} folder
 * @param {string} [relative]
 * @returns {string[]} paths relative to the folder
 */
function listFiles(folder, relative = '') {
  return fs.readdirSync(Path.join(folder, relative), { withFileTypes: true }).flatMap((entry) => {
    const path = Path.join(relative, entry.name)
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) return []
    return entry.isDirectory() ? listFiles(folder, path) : [path]
  })
}

/**
 * Create a plugin from the starter template
 *
 * @param {string} folder where to create the plugin. Must not exist, or be empty.
 * @param {Object} [options]
 * @param {string} [options.name] display name of the plugin. Defaults to one made from the folder name.
 * @param {string} [options.id] plugin id. Defaults to a new UUID.
 * @returns {{ path: string, manifest: Object, files: string[] }}
 */
function createPlugin(folder, { name, id } = {}) {
  const target = Path.resolve(folder)
  if (fs.existsSync(target) && (!fs.statSync(target).isDirectory() || fs.readdirSync(target).length)) {
    throw new Error(`${target} already exists and is not an empty folder`)
  }
  const pluginName = (name || '').trim() || toDisplayName(Path.basename(target))
  const targetSdkPath = Path.join(target, 'sdk')

  const files = []
  for (const file of listFiles(STARTER_PATH)) {
    const source = Path.join(STARTER_PATH, file)
    const destination = Path.join(target, file)
    let content = fs.readFileSync(source, 'utf8')
    // Paths to the SDK, like '../sdk/' in index.js, point to the plugin's own copy
    const fromSdk = toPosix(Path.relative(Path.dirname(source), SDK_PATH))
    const toSdk = toPosix(Path.relative(Path.dirname(destination), targetSdkPath))
    content = content.split(`'${fromSdk}/`).join(`'${toSdk.startsWith('.') ? toSdk : `./${toSdk}`}/`)
    content = content.split(`"${fromSdk}/`).join(`"${toSdk.startsWith('.') ? toSdk : `./${toSdk}`}/`)

    if (file === 'manifest.json') {
      const manifest = JSON.parse(content)
      manifest.id = id || crypto.randomUUID()
      manifest.name = pluginName
      manifest.description = 'What the plugin does'
      content = `${JSON.stringify(manifest, null, 2)}\n`
    } else if (file === 'package.json') {
      const pkg = JSON.parse(content)
      pkg.name = toPackageName(Path.basename(target))
      content = `${JSON.stringify(pkg, null, 2)}\n`
    } else if (file === 'test/plugin.test.js' || file === Path.join('test', 'plugin.test.js')) {
      content = content.replace(/Starter Plugin v0\.1\.0 started/g, `${pluginName} v0.1.0 started`)
    }
    fs.mkdirSync(Path.dirname(destination), { recursive: true })
    fs.writeFileSync(destination, content)
    files.push(toPosix(file))
  }

  fs.mkdirSync(targetSdkPath, { recursive: true })
  for (const file of SDK_FILES) {
    fs.copyFileSync(Path.join(SDK_PATH, file), Path.join(targetSdkPath, file))
    files.push(`sdk/${file}`)
  }

  const manifest = JSON.parse(fs.readFileSync(Path.join(target, 'manifest.json'), 'utf8'))
  return { path: target, manifest, files: files.sort() }
}

function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
    return
  }
  if (args.help || !args.folder) {
    console.log('Create a new Audiobookshelf plugin from the starter template.\n\nUsage: node create-plugin.js <folder> [--name "My Plugin"]')
    if (!args.help) process.exitCode = 1
    return
  }

  let result
  try {
    result = createPlugin(args.folder, { name: args.name || undefined })
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
    return
  }
  console.log(`Created "${result.manifest.name}" in ${result.path}, with id ${result.manifest.id}:\n`)
  for (const file of result.files) console.log(`  ${file}`)
  console.log(`
Next:
  - Run its tests:  cd ${JSON.stringify(result.path)} && node --test
  - Try it on a development server: start Audiobookshelf with ALLOW_PLUGINS=1 and
    DEV_PLUGINS_PATH set to ${JSON.stringify(Path.dirname(result.path))}. The plugin reloads when you save a file,
    and its logs are on its page under Settings > Plugins.`)
}

if (require.main === module) main()

module.exports = { createPlugin, parseArgs, toDisplayName, toPackageName }
