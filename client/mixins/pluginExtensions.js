/**
 * Helpers for running plugin extension actions.
 * @see server/controllers/PluginController.js runAction
 */
export default {
  methods: {
    /**
     * Default values for plugin form fields
     *
     * @param {Object[]} formFields
     * @returns {Object}
     */
    getPluginFormDefaults(formFields) {
      const values = {}
      ;(formFields || []).forEach((field) => {
        if (field.default !== undefined && field.default !== null) values[field.name] = field.default
        else values[field.name] = field.type === 'checkbox' ? false : field.type === 'number' || field.type === 'select' ? null : ''
      })
      return values
    },
    /**
     * Send a plugin extension action to the server and toast the result
     *
     * @param {{ pluginId: string, extension: { name: string } }} pluginExtension
     * @param {string} entityId id of the entity for the extension target (e.g. library item id)
     * @param {Object} [data] values from the extension prompt form
     * @returns {Promise<boolean>} true if the action succeeded
     */
    async runPluginExtensionAction(pluginExtension, entityId, data = {}) {
      try {
        const result = await this.$axios.$post(`/api/plugins/${encodeURIComponent(pluginExtension.pluginId)}/action`, {
          extension: pluginExtension.extension.name,
          entityId,
          data
        })
        this.$toast.success(result?.message || this.$strings.ToastPluginActionSuccess)
        return true
      } catch (error) {
        console.error('Plugin action failed', error)
        const message = typeof error.response?.data === 'string' && error.response.data ? error.response.data : this.$strings.ToastPluginActionFailed
        this.$toast.error(message)
        return false
      }
    }
  }
}
