// @ts-check
/**
 * A new Audiobookshelf plugin. See the plugin docs for the hooks and the plugin API:
 * https://github.com/advplyr/audiobookshelf/blob/master/docs/plugins/README.md
 *
 * @typedef {import('../sdk/audiobookshelf-plugin').PluginHooks<Config>} Hooks
 * @typedef {{ greeting: string }} Config the settings in "config" in manifest.json
 */

/**
 * Called when the plugin starts
 *
 * @type {Hooks['init']}
 */
module.exports.init = async (context) => {
  context.log.info(`${context.plugin.name} v${context.plugin.version} started`)
}

/**
 * Called when a user clicks "Say hello" in the menu of an item ("extensions" in manifest.json)
 *
 * @type {Hooks['onAction']}
 */
module.exports.onAction = async (context, actionName, target, data) => {
  if (actionName !== 'sayHello') return { error: `Unknown action "${actionName}"` }

  const { greeting } = context.getConfig()
  const title = context.libraryItem?.media.metadata.title || 'this item'

  // Storage for the user who clicked, kept in the database
  await context.userStorage.update('helloCount', (count = 0) => count + 1)
  const count = context.userStorage.get('helloCount')

  return { message: `${greeting}, ${context.user.username}! You said hello to "${title}" (${count} times so far).` }
}
