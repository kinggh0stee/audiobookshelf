<template>
  <div>
    <div class="flex items-center mb-4">
      <nuxt-link to="/config/plugins" class="hover:underline">
        <h1 class="text-lg">{{ $strings.HeaderPlugins }}</h1>
      </nuxt-link>
      <span class="material-symbols text-2xl px-1">chevron_right</span>
      <h1 class="text-lg">{{ plugin.name }}</h1>
    </div>

    <app-settings-content :header-text="plugin.name">
      <template #header-items>
        <p v-if="plugin.version" class="text-sm text-gray-300 ml-2">v{{ plugin.version }}</p>
      </template>

      <p v-if="plugin.owner" class="text-sm text-gray-300 mb-2">{{ $strings.LabelAuthor }}: {{ plugin.owner }}</p>
      <p v-if="plugin.description" class="text-gray-200 mb-4">{{ plugin.description }}</p>

      <div v-if="documentationUrl || repositoryUrl" class="flex flex-wrap items-center mb-4 text-sm">
        <a v-if="documentationUrl" :href="documentationUrl" target="_blank" rel="noopener noreferrer" class="flex items-center text-blue-400 hover:underline mr-6"> <span class="material-symbols text-base mr-1">menu_book</span>{{ $strings.LabelDocumentation }} </a>
        <a v-if="repositoryUrl" :href="repositoryUrl" target="_blank" rel="noopener noreferrer" class="flex items-center text-blue-400 hover:underline"> <span class="material-symbols text-base mr-1">code</span>{{ $strings.LabelRepository }} </a>
      </div>

      <p v-if="plugin.status !== 'running'" class="text-sm text-warning mb-4">{{ plugin.hasRecord ? $strings.MessagePluginNotRunning : $strings.MessagePluginEnableToChangeSettings }}</p>

      <div class="w-full h-px bg-white/10 my-4" />

      <form v-if="configFormFields.length" @submit.prevent="submitForm">
        <p v-if="configDescription" class="text-gray-200 mb-2">{{ configDescription }}</p>
        <plugins-form-fields v-model="newConfig" :form-fields="configFormFields" :secrets-set="plugin.secretsSet || []" :id-prefix="`plugin-config-${plugin.id}`" :disabled="saving || !plugin.hasRecord" />

        <div class="flex items-center justify-between pt-4">
          <ui-btn :disabled="saving || !hasUpdates" type="button" @click="resetChanges">{{ $strings.ButtonReset }}</ui-btn>
          <ui-btn :loading="saving" :disabled="!hasUpdates || !plugin.hasRecord" type="submit">{{ $strings.ButtonSave }}</ui-btn>
        </div>
      </form>
      <p v-else class="text-gray-300">{{ $strings.MessagePluginHasNoConfig }}</p>
    </app-settings-content>
  </div>
</template>

<script>
import pluginExtensionsMixin from '@/mixins/pluginExtensions'

export default {
  mixins: [pluginExtensionsMixin],
  async asyncData({ store, params, redirect, app }) {
    if (!store.getters['user/getIsAdminOrUp'] || !store.getters['getPluginsEnabled']) {
      return redirect('/config')
    }
    const plugin = await app.$axios.$get(`/api/plugins/${encodeURIComponent(params.id)}`).catch((error) => {
      console.error('Failed to get plugin', error)
      return null
    })
    if (!plugin) {
      return redirect('/config/plugins')
    }
    return {
      plugin
    }
  },
  data() {
    return {
      saving: false,
      newConfig: {}
    }
  },
  computed: {
    configFormFields() {
      return this.plugin.manifest?.config?.formFields || []
    },
    configDescription() {
      return this.plugin.manifest?.config?.description || null
    },
    documentationUrl() {
      return this.safeUrl(this.plugin.documentationUrl)
    },
    repositoryUrl() {
      return this.safeUrl(this.plugin.repositoryUrl)
    },
    savedConfig() {
      const config = this.plugin.config || {}
      const values = this.getPluginFormDefaults(this.configFormFields)
      this.configFormFields.forEach((field) => {
        if (field.type === 'password') {
          // The server never sends saved passwords. An empty value keeps the saved one.
          values[field.name] = ''
        } else if (config[field.name] !== undefined && config[field.name] !== null) {
          values[field.name] = config[field.name]
        }
      })
      return values
    },
    hasUpdates() {
      return this.configFormFields.some((field) => this.newConfig[field.name] !== this.savedConfig[field.name])
    }
  },
  methods: {
    safeUrl(url) {
      return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null
    },
    resetChanges() {
      this.newConfig = { ...this.savedConfig }
    },
    async submitForm() {
      if (this.saving) return
      this.saving = true
      try {
        const data = await this.$axios.$post(`/api/plugins/${encodeURIComponent(this.plugin.id)}/config`, { config: this.newConfig })
        this.plugin = data.plugin
        this.resetChanges()
        this.$toast.success(data.message || this.$strings.ToastPluginConfigSaved)
      } catch (error) {
        console.error('Failed to save plugin config', error)
        this.$toast.error(error.response?.data || this.$strings.ToastPluginConfigSaveFailed)
      } finally {
        this.saving = false
      }
    },
    async pluginsUpdated() {
      // Keep the status current. Unsaved changes in the form stay.
      const plugin = await this.$axios.$get(`/api/plugins/${encodeURIComponent(this.plugin.id)}`).catch((error) => {
        console.error('Failed to get plugin', error)
        return null
      })
      if (plugin) this.plugin = plugin
      else this.$router.replace('/config/plugins')
    }
  },
  mounted() {
    this.resetChanges()
    this.$eventBus.$on('plugins-updated', this.pluginsUpdated)
  },
  beforeDestroy() {
    this.$eventBus.$off('plugins-updated', this.pluginsUpdated)
  }
}
</script>
