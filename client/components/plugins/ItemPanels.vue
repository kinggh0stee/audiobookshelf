<template>
  <div v-if="shownPanels.length" class="w-full">
    <div v-for="entry in shownPanels" :key="entry.key" class="w-full mt-6 bg-primary/40 rounded-md px-4 py-3" :data-plugin-panel="entry.key">
      <div class="flex items-baseline mb-1">
        <p class="text-lg font-semibold grow min-w-0 truncate">{{ entry.panel.title || entry.pluginExtension.extension.label }}</p>
        <p class="text-xs text-gray-400 pl-2 shrink-0">{{ entry.pluginExtension.pluginName }}</p>
      </div>
      <p v-if="entry.panel.text" dir="auto" class="text-sm text-gray-100 whitespace-pre-line break-words">{{ entry.panel.text }}</p>
      <table v-if="entry.panel.rows.length" class="text-sm mt-2">
        <tr v-for="(row, index) in entry.panel.rows" :key="index">
          <td class="text-gray-300 pr-4 py-0.5 align-top whitespace-nowrap">{{ row.label }}</td>
          <td dir="auto" class="text-gray-100 py-0.5 break-words">{{ row.value }}</td>
        </tr>
      </table>
      <div v-if="entry.links.length" class="flex flex-wrap gap-x-4 gap-y-1 mt-2">
        <a v-for="(link, index) in entry.links" :key="index" :href="link.url" target="_blank" rel="noopener noreferrer" class="text-sm text-blue-400 hover:underline flex items-center">{{ link.label }}<span class="material-symbols text-sm pl-0.5">open_in_new</span></a>
      </div>
    </div>
  </div>
</template>

<script>
/**
 * Panels that plugins add to the item page ("item.detail.panel" extensions).
 * Plugins send plain text, rows and links. Nothing they send is shown as HTML.
 */
export default {
  props: {
    libraryItemId: {
      type: String,
      required: true
    }
  },
  data() {
    return {
      panels: {},
      loadId: 0
    }
  },
  watch: {
    libraryItemId() {
      this.loadPanels()
    },
    panelKeys() {
      this.loadPanels()
    }
  },
  computed: {
    pluginExtensions() {
      return this.$store.getters['getPluginExtensions']('item.detail.panel')
    },
    panelKeys() {
      return this.pluginExtensions.map((pluginExtension) => this.getKey(pluginExtension)).join(',')
    },
    shownPanels() {
      return this.pluginExtensions
        .map((pluginExtension) => {
          const key = this.getKey(pluginExtension)
          const panel = this.panels[key]
          if (!panel) return null
          const links = (panel.links || []).filter((link) => typeof link.url === 'string' && /^https?:\/\//i.test(link.url))
          return { key, pluginExtension, panel: { ...panel, rows: panel.rows || [] }, links }
        })
        .filter(Boolean)
    }
  },
  methods: {
    getKey(pluginExtension) {
      return `${pluginExtension.pluginId}:${pluginExtension.extension.name}`
    },
    async loadPanel(pluginExtension) {
      const url = `/api/plugins/${encodeURIComponent(pluginExtension.pluginId)}/panels/${encodeURIComponent(pluginExtension.extension.name)}?entityId=${encodeURIComponent(this.libraryItemId)}`
      const data = await this.$axios.$get(url).catch((error) => {
        console.error(`Failed to load plugin panel "${pluginExtension.extension.name}"`, error)
        return null
      })
      return data?.panel || null
    },
    async loadPanels() {
      // Only the newest load updates the panels, e.g. after going to another item
      const loadId = ++this.loadId
      const extensions = this.pluginExtensions
      const results = await Promise.all(extensions.map((pluginExtension) => this.loadPanel(pluginExtension)))
      if (loadId !== this.loadId) return
      const panels = {}
      extensions.forEach((pluginExtension, index) => {
        if (results[index]) panels[this.getKey(pluginExtension)] = results[index]
      })
      this.panels = panels
    }
  },
  mounted() {
    this.loadPanels()
  }
}
</script>
