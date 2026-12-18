<template>
  <div id="page-wrapper" class="page p-6 overflow-y-auto relative" :class="streamLibraryItem ? 'streaming' : ''">
    <div class="w-full max-w-4xl mx-auto">
      <div class="flex items-center">
        <span v-if="icon" class="material-symbols text-2xl mr-2" aria-hidden="true">{{ icon }}</span>
        <h1 class="text-2xl min-w-0 break-words">{{ title }}</h1>
        <div class="grow" />
        <ui-tooltip :text="$strings.ButtonRefresh" direction="bottom">
          <ui-icon-btn icon="refresh" outlined borderless :disabled="loading || !!processing" :aria-label="$strings.ButtonRefresh" @click="loadPage" />
        </ui-tooltip>
      </div>
      <p v-if="pluginName" class="text-sm text-gray-400 mb-4">{{ $getString('LabelPluginPageFrom', [pluginName]) }}</p>

      <div v-if="loading && !content" class="flex justify-center py-8">
        <ui-loading-indicator />
      </div>
      <p v-else-if="error" class="text-error border border-error/50 rounded-md px-3 py-2 my-4 break-words" role="alert">{{ error }}</p>
      <plugins-page-frame v-else-if="frameBlock" :key="frameBlock.url" :url="frameBlock.url" :plugin-id="pluginId" :page-name="pageName" :title="title" />
      <plugins-page-blocks v-else-if="content" :blocks="content.blocks" :processing="processing" :disabled="!!processing || loading" @action="runAction" />
    </div>
  </div>
</template>

<script>
import { translate } from '@/plugins/pluginForms'

/**
 * A page of a plugin, built by the plugin's onPage hook from blocks the web app shows itself,
 * or one of the plugin's HTML files in a sandboxed frame
 */
export default {
  asyncData({ store, redirect }) {
    if (!store.getters['getPluginsEnabled']) return redirect('/')
  },
  data() {
    return {
      loading: false,
      error: null,
      /** @type {{ name: string, label: string, labelKey: string|null, icon: string|null }|null} */
      page: null,
      pluginName: null,
      /** @type {{ title: string|null, blocks: Object[] }|null} */
      content: null,
      /** @type {{ action: string, rowId: string|null }|null} */
      processing: null
    }
  },
  computed: {
    streamLibraryItem() {
      return this.$store.state.streamLibraryItem
    },
    pluginId() {
      return this.$route.params.id
    },
    pageName() {
      return this.$route.params.page
    },
    apiPath() {
      return `/api/plugins/${encodeURIComponent(this.pluginId)}/pages/${encodeURIComponent(this.pageName)}`
    },
    pluginStrings() {
      const plugin = (this.$store.state.plugins || []).find((p) => p.id === this.pluginId)
      return plugin?.strings || {}
    },
    title() {
      if (this.content?.title) return this.content.title
      if (this.page) return translate(this.pluginStrings, this.page.labelKey, this.page.label)
      return this.$strings.HeaderPluginPages
    },
    icon() {
      return this.page?.icon || null
    },
    /** HTML pages are a single "frame" block: the plugin's file in a sandboxed iframe */
    frameBlock() {
      return this.content?.blocks?.find((block) => block.type === 'frame') || null
    }
  },
  watch: {
    apiPath() {
      this.content = null
      this.page = null
      this.loadPage()
    }
  },
  methods: {
    getErrorMessage(error, fallback) {
      const data = error.response?.data
      return typeof data === 'string' && data ? data : fallback
    },
    async loadPage() {
      this.loading = true
      try {
        const data = await this.$axios.$get(this.apiPath, { params: { lang: this.$languageCodes.current } })
        this.page = data.page
        this.pluginName = data.plugin?.name || null
        this.content = data.content
        this.error = null
      } catch (error) {
        console.error('Failed to load plugin page', error)
        this.content = null
        this.error = error.response?.status === 403 ? this.$strings.MessagePluginPageNoAccess : this.getErrorMessage(error, this.$strings.ToastFailedToLoadData)
      } finally {
        this.loading = false
      }
    },
    /**
     * @param {{ action: string, rowId: string|null, values: Object|null }} payload from plugins-page-blocks
     */
    async runAction({ action, rowId, values }) {
      if (this.processing) return
      this.processing = { action, rowId }
      try {
        const data = await this.$axios.$post(`${this.apiPath}/action`, { action, rowId, values, lang: this.$languageCodes.current })
        this.$toast.success(data?.message || this.$strings.ToastPluginActionSuccess)
        // The action can change what the page shows
        await this.loadPage()
      } catch (error) {
        console.error('Failed to run plugin page action', error)
        this.$toast.error(this.getErrorMessage(error, this.$strings.ToastPluginActionFailed))
        // Not on the page anymore: show what the page has now
        if (error.response?.status === 404) await this.loadPage()
      } finally {
        this.processing = null
      }
    },
    pluginsUpdated() {
      // The plugin may have stopped, or changed its pages
      if (!this.processing) this.loadPage()
    }
  },
  mounted() {
    this.loadPage()
    this.$eventBus.$on('plugins-updated', this.pluginsUpdated)
  },
  beforeDestroy() {
    this.$eventBus.$off('plugins-updated', this.pluginsUpdated)
  }
}
</script>
