<template>
  <div>
    <app-settings-content :header-text="$strings.HeaderPlugins" :description="$strings.MessagePluginsDescription">
      <p v-if="pluginsPath" class="text-sm text-gray-300 mb-4 break-all">{{ $getString('MessagePluginsDirectory', [pluginsPath]) }}</p>

      <div v-if="loading" class="flex justify-center py-8">
        <ui-loading-indicator />
      </div>
      <p v-else-if="!plugins.length" class="text-center text-gray-300 py-8">{{ $strings.MessageNoPlugins }}</p>
      <div v-else>
        <component :is="plugin.isLoaded ? 'nuxt-link' : 'div'" v-for="plugin in plugins" :key="plugin.dirname" :to="plugin.isLoaded ? `/config/plugins/${plugin.id}` : undefined" class="flex items-start px-3 py-3 border-b border-white/10" :class="plugin.isLoaded ? 'hover:bg-primary/30 cursor-pointer' : ''">
          <span class="material-symbols text-2xl mr-3" :class="plugin.isLoaded ? 'text-success' : 'text-error'">{{ plugin.isLoaded ? 'extension' : 'extension_off' }}</span>
          <div class="grow min-w-0">
            <div class="flex items-baseline flex-wrap">
              <p class="text-base font-semibold mr-2">{{ plugin.name }}</p>
              <p v-if="plugin.version" class="text-sm text-gray-300 mr-2">v{{ plugin.version }}</p>
              <p v-if="plugin.author" class="text-sm text-gray-400">{{ plugin.author }}</p>
            </div>
            <p v-if="plugin.description" class="text-sm text-gray-200 pt-1">{{ plugin.description }}</p>
            <p v-if="!plugin.isLoaded" class="text-sm text-error pt-1 break-words">{{ $strings.LabelPluginFailedToLoad }}: {{ plugin.error }}</p>
            <p class="text-xs text-gray-400 pt-1 font-mono">{{ plugin.dirname }}</p>
          </div>
          <span v-if="plugin.isLoaded" class="material-symbols text-xl text-gray-300 self-center">chevron_right</span>
        </component>
      </div>
    </app-settings-content>
  </div>
</template>

<script>
export default {
  asyncData({ store, redirect }) {
    if (!store.getters['user/getIsAdminOrUp'] || !store.getters['getPluginsEnabled']) {
      redirect('/config')
    }
  },
  data() {
    return {
      loading: false,
      pluginsPath: null,
      plugins: []
    }
  },
  methods: {
    async loadPlugins() {
      this.loading = true
      try {
        const data = await this.$axios.$get('/api/plugins')
        this.pluginsPath = data.pluginsPath
        this.plugins = data.plugins || []
      } catch (error) {
        console.error('Failed to load plugins', error)
        this.$toast.error(error.response?.data || 'Failed to load plugins')
      } finally {
        this.loading = false
      }
    }
  },
  mounted() {
    this.loadPlugins()
  }
}
</script>
