const Logger = require('../../Logger')
const Database = require('../../Database')
const { validateFormValues, getDefaultFormValues, redactSecrets } = require('../../utils/pluginManifest')
const { enqueue, toPlainUser } = require('../../utils/pluginApi')
const { isPlainObject } = require('./shared')

/**
 * @typedef {import('../PluginManager').PluginEntry} PluginEntry
 * @typedef {import('../PluginManager').PluginHookResult} PluginHookResult
 */

/** Plugin settings and the settings and data of each user. The methods are added to PluginManager. */
class PluginManagerSettings {
  /**
   * Validate and save plugin config. A running plugin's onConfigSave hook can reject the config by returning { error }.
   * Keys in the stored config that are not config form fields are kept.
   * Password fields left empty keep their saved value; null clears them.
   *
   * @param {PluginEntry} plugin
   * @param {*} configInput
   * @returns {Promise<PluginHookResult & { errors?: string[] }>}
   */
  async saveConfig(plugin, configInput) {
    const formFields = plugin.manifest.config?.formFields || []
    if (!formFields.some((field) => field.type !== 'section')) {
      return { success: false, message: null, errors: ['Plugin has no config'] }
    }
    if (!plugin.instance) {
      return { success: false, message: null, errors: ['Enable the plugin before changing its settings'] }
    }

    const currentConfig = isPlainObject(plugin.instance.config) ? plugin.instance.config : {}
    const { values, errors, hiddenFields } = validateFormValues(formFields, configInput, { storedValues: currentConfig })
    if (!errors.length) errors.push(...(await this.checkFormEntityValues(formFields, values, hiddenFields, null)))
    if (errors.length) {
      return { success: false, message: null, errors }
    }

    let hookResult = { success: true, message: null }
    if (plugin.status === 'running' && plugin.hooks.has('onConfigSave')) {
      hookResult = await this.callHook(plugin, 'onConfigSave', {}, [values])
      if (!hookResult.success) return hookResult
    }

    plugin.instance.config = { ...currentConfig, ...values }
    await plugin.instance.save()
    // The plugin API in the plugin's process has a copy of the config
    if (plugin.process) plugin.process.send({ type: 'config', config: plugin.instance.config, allowedHosts: this.getAllowedHosts(plugin) })
    this.logPlugin(plugin, 'info', `Saved config for plugin "${plugin.manifest.name}"`)
    return hookResult
  }

  /**
   * Check that the libraries and users picked in library and user fields exist.
   * Ids that do not exist, or libraries the user cannot access, are left out.
   * A required field that is shown and has none left is an error.
   *
   * @param {import('../../utils/pluginManifest').PluginFormField[]} formFields
   * @param {Object<string, *>} values validated values, changed in place
   * @param {string[]} hiddenFields fields hidden by a showIf condition
   * @param {import('../../models/User')|null} user the user filling in the form, null for the settings for admins
   * @returns {Promise<string[]>} errors
   */
  async checkFormEntityValues(formFields, values, hiddenFields, user) {
    const errors = []
    for (const field of formFields) {
      if ((field.type !== 'library' && field.type !== 'user') || !values[field.name] || !values[field.name].length) continue
      const ids = Array.isArray(values[field.name]) ? values[field.name] : [values[field.name]]
      const model = field.type === 'library' ? Database.libraryModel : Database.userModel
      const existing = new Set((await model.findAll({ where: { id: ids }, attributes: ['id'] })).map((record) => record.id))
      const kept = ids.filter((id) => existing.has(id) && (field.type !== 'library' || !user || user.checkCanAccessLibrary(id)))
      if (kept.length !== ids.length) {
        Logger.warn(`[PluginManager] Left out ${ids.length - kept.length} unknown ${field.type} id(s) from "${field.name}"`)
      }
      values[field.name] = Array.isArray(values[field.name]) ? kept : kept[0] || null
      if (field.required && !hiddenFields.includes(field.name) && !kept.length) {
        errors.push(`"${field.label}" is required`)
      }
    }
    return errors
  }

  /**
   * @param {PluginEntry} plugin
   * @param {string} userId
   * @returns {Promise<import('../../models/PluginUserData')|null>}
   */
  getUserData(plugin, userId) {
    return Database.pluginUserDataModel.findOne({ where: { pluginId: plugin.manifest.id, userId } })
  }

  /**
   * Change a user's data for a plugin and save it. Changes to the same user's data happen one at a time.
   *
   * @param {PluginEntry} plugin
   * @param {string} userId
   * @param {(userData: import('../../models/PluginUserData')) => void} change changes the record
   */
  updateUserData(plugin, userId, change) {
    return enqueue(this.storageQueues, `user:${plugin.manifest.id}:${userId}`, async () => {
      const [userData] = await Database.pluginUserDataModel.findOrCreate({ where: { pluginId: plugin.manifest.id, userId } })
      change(userData)
      if (userData.changed()) await userData.save()
    })
  }

  /**
   * @param {PluginEntry} plugin
   * @param {import('../../models/PluginUserData')|null} userData
   * @returns {Object<string, *>} the user's settings for the plugin, with defaults for fields they did not save
   */
  getUserConfig(plugin, userData) {
    const defaults = getDefaultFormValues(plugin.manifest.userConfig?.formFields)
    return { ...defaults, ...(isPlainObject(userData?.config) ? structuredClone(userData.config) : {}) }
  }

  /**
   * @param {PluginEntry} plugin
   * @returns {Promise<{ user: import('../../utils/pluginApi').PluginPlainUser, config: Object<string, *> }[]>} active users who saved settings for the plugin
   */
  async listUsersWithConfig(plugin) {
    const userDatas = await Database.pluginUserDataModel.findAll({
      where: { pluginId: plugin.manifest.id },
      include: { model: Database.userModel, attributes: ['id', 'username', 'type', 'isActive'] }
    })
    return userDatas.filter((userData) => isPlainObject(userData.config) && userData.user?.isActive).map((userData) => ({ user: toPlainUser(userData.user), config: this.getUserConfig(plugin, userData) }))
  }

  /**
   * Validate and save a user's settings for a plugin. A running plugin's onUserConfigSave hook can reject them by returning { error }.
   * Password fields left empty keep their saved value; null clears them.
   *
   * @param {PluginEntry} plugin
   * @param {import('../../models/User')} user
   * @param {*} configInput
   * @returns {Promise<PluginHookResult & { errors?: string[] }>}
   */
  async saveUserConfig(plugin, user, configInput) {
    const formFields = plugin.manifest.userConfig?.formFields || []
    if (!formFields.length) {
      return { success: false, message: null, errors: ['Plugin has no settings for users'] }
    }

    const userData = await this.getUserData(plugin, user.id)
    const currentConfig = isPlainObject(userData?.config) ? userData.config : {}
    const { values, errors, hiddenFields } = validateFormValues(formFields, configInput, { storedValues: currentConfig })
    if (!errors.length) errors.push(...(await this.checkFormEntityValues(formFields, values, hiddenFields, user)))
    if (errors.length) {
      return { success: false, message: null, errors }
    }

    let hookResult = { success: true, message: null }
    if (plugin.status === 'running' && plugin.hooks.has('onUserConfigSave')) {
      const contextProps = { ...(await this.getUserContext(plugin, user)), userConfig: this.getUserConfig(plugin, userData) }
      hookResult = await this.callHook(plugin, 'onUserConfigSave', contextProps, [structuredClone(values)])
      if (!hookResult.success) return hookResult
    }

    await this.updateUserData(plugin, user.id, (record) => {
      record.config = { ...(isPlainObject(record.config) ? record.config : {}), ...values }
      record.changed('config', true)
    })
    this.logPlugin(plugin, 'info', `User "${user.username}" saved their settings for plugin "${plugin.manifest.name}"`)
    return hookResult
  }

  /**
   * A user's settings for the running plugins that have settings for users, for their account page.
   * Password values are left out.
   *
   * @param {import('../../models/User')} user
   */
  async getUserSettings(user) {
    const plugins = this.loadedPlugins.filter((plugin) => plugin.manifest.userConfig)
    const settings = []
    for (const plugin of plugins) {
      const { config, secretsSet } = redactSecrets(plugin.manifest.userConfig.formFields, this.getUserConfig(plugin, await this.getUserData(plugin, user.id)))
      settings.push({
        id: plugin.manifest.id,
        name: plugin.manifest.name,
        descriptionKey: plugin.manifest.descriptionKey,
        localization: plugin.manifest.localization,
        userConfig: plugin.manifest.userConfig,
        config,
        secretsSet
      })
    }
    return settings
  }
}

module.exports = PluginManagerSettings
