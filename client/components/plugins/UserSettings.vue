<template>
  <div v-if="plugins.length">
    <div class="w-full h-px bg-white/10 my-4" />

    <app-settings-content :header-text="$strings.HeaderPluginSettings">
      <p class="text-sm text-gray-300 mb-2">{{ $strings.MessagePluginUserSettingsDescription }}</p>
      <div v-for="(plugin, index) in plugins" :key="plugin.id" class="py-2" :class="index > 0 ? 'border-t border-white/10 mt-2 pt-4' : ''" :data-plugin="plugin.id">
        <p class="text-lg font-semibold mb-1">{{ plugin.name }}</p>
        <plugins-config-form :form-fields="plugin.formFields" :description="plugin.description" :config="plugin.config" :secrets-set="plugin.secretsSet" :save-url="`/api/plugins/${encodeURIComponent(plugin.id)}/user-config`" :id-prefix="`plugin-user-config-${plugin.id}`" @saved="settingsSaved(plugin.id, $event)" />
      </div>
    </app-settings-content>
  </div>
</template>

<script>
import { getPluginStrings, translate, translateFormFields } from '@/plugins/pluginForms'

/**
 * The signed-in user's own settings for plugins with "userConfig" (account page)
 */
export default {
  data() {
    return {
      settings: []
    }
  },
  computed: {
    hasPluginsWithUserSettings() {
      const plugins = this.$store.state.plugins
      return Array.isArray(plugins) && plugins.some((plugin) => plugin.hasUserConfig)
    },
    plugins() {
      return this.settings.map((plugin) => {
        const strings = getPluginStrings(plugin.localization, this.$languageCodes.current)
        const userConfig = plugin.userConfig || {}
        return {
          id: plugin.id,
          name: plugin.name,
          description: translate(strings, userConfig.descriptionKey, userConfig.description) || null,
          formFields: translateFormFields(userConfig.formFields, strings),
          config: plugin.config || null,
          secretsSet: plugin.secretsSet || []
        }
      })
    }
  },
  methods: {
    async loadSettings() {
      if (!this.hasPluginsWithUserSettings) {
        this.settings = []
        return
      }
      const data = await this.$axios.$get('/api/plugins/user-settings').catch((error) => {
        console.error('Failed to load plugin settings', error)
        return null
      })
      this.settings = data?.plugins || []
    },
    settingsSaved(pluginId, data) {
      if (!data?.plugin) return
      this.settings = this.settings.map((plugin) => (plugin.id === pluginId ? data.plugin : plugin))
    }
  },
  mounted() {
    this.loadSettings()
    this.$eventBus.$on('plugins-updated', this.loadSettings)
  },
  beforeDestroy() {
    this.$eventBus.$off('plugins-updated', this.loadSettings)
  }
}
</script>
