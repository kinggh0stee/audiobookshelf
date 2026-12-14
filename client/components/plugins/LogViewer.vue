<template>
  <div>
    <div class="flex flex-wrap items-end gap-2 mb-1">
      <h2 class="text-lg mr-auto">{{ $strings.HeaderLogs }}</h2>
      <ui-dropdown v-model="minLevel" :items="levelItems" small class="w-48" />
      <ui-btn small :disabled="!visibleEntries.length" @click.stop="copyLogs">{{ $strings.ButtonCopy }}</ui-btn>
      <ui-btn small :disabled="!entries.length || clearing" @click.stop="clearLogs">{{ $strings.ButtonClear }}</ui-btn>
    </div>
    <p class="text-sm text-gray-300 mb-2">{{ $getString('MessagePluginLogsDescription', [String(maxEntries)]) }}</p>
    <div ref="container" class="plugin-log-container bg-primary rounded-md overflow-y-auto overflow-x-hidden shadow-inner" @scroll="onScroll">
      <div v-for="entry in visibleEntries" :key="entry.id" class="flex items-start px-2 py-0.5 text-xs font-mono" :class="levelStyles[entry.level].background" :data-log-level="entry.level">
        <span class="text-gray-400 shrink-0 w-20">{{ entry.time }}</span>
        <span class="shrink-0 w-12 font-semibold uppercase" :class="levelStyles[entry.level].text">{{ entry.level }}</span>
        <span v-if="entry.source === 'server'" class="shrink-0 mr-2 px-1 rounded-sm bg-white/10 text-gray-300" :title="$strings.LabelPluginLogFromServerHelp">{{ $strings.LabelPluginLogFromServer }}</span>
        <span class="grow min-w-0 whitespace-pre-wrap break-words">{{ entry.message }}</span>
      </div>
      <p v-if="!visibleEntries.length" class="p-4 text-center text-sm text-gray-400">{{ loading ? $strings.MessageLoading : $strings.MessageNoLogs }}</p>
    </div>
  </div>
</template>

<script>
const LEVELS = ['debug', 'info', 'warn', 'error']

export default {
  props: {
    pluginId: {
      type: String,
      required: true
    }
  },
  data() {
    return {
      loading: true,
      clearing: false,
      /** @type {{ id: number, timestamp: string, level: string, source: string, message: string }[]} */
      entries: [],
      maxEntries: 500,
      minLevel: 'debug',
      /** Follow new lines while the list is scrolled to the bottom */
      atBottom: true,
      levelStyles: {
        debug: { text: 'text-gray-400', background: '' },
        info: { text: 'text-info', background: '' },
        warn: { text: 'text-warning', background: 'bg-warning/10' },
        error: { text: 'text-error', background: 'bg-error/10' }
      }
    }
  },
  computed: {
    levelItems() {
      return [
        { value: 'debug', text: this.$strings.LabelPluginLogLevelAll },
        { value: 'info', text: this.$strings.LabelPluginLogLevelInfo },
        { value: 'warn', text: this.$strings.LabelPluginLogLevelWarn },
        { value: 'error', text: this.$strings.LabelPluginLogLevelError }
      ]
    },
    lastId() {
      return this.entries.length ? this.entries[this.entries.length - 1].id : 0
    },
    visibleEntries() {
      const minIndex = LEVELS.indexOf(this.minLevel)
      return this.entries
        .filter((entry) => LEVELS.indexOf(entry.level) >= minIndex)
        .map((entry) => ({
          ...entry,
          level: LEVELS.includes(entry.level) ? entry.level : 'info',
          time: this.formatTime(entry.timestamp)
        }))
    }
  },
  watch: {
    visibleEntries() {
      if (this.atBottom) this.$nextTick(this.scrollToBottom)
    }
  },
  methods: {
    formatTime(timestamp) {
      const date = new Date(timestamp)
      return isNaN(date.getTime()) ? '' : this.$formatJsTime(date, 'HH:mm:ss')
    },
    /**
     * Add lines that are not in the list yet, keeping the newest maxEntries
     */
    addEntries(newEntries) {
      const known = new Set(this.entries.map((entry) => entry.id))
      const added = (newEntries || []).filter((entry) => entry && Number.isInteger(entry.id) && !known.has(entry.id))
      if (!added.length) return
      const entries = this.entries.concat(added)
      entries.sort((a, b) => a.id - b.id)
      this.entries = entries.slice(-this.maxEntries)
    },
    async loadEntries() {
      try {
        const data = await this.$axios.$get(`/api/plugins/${encodeURIComponent(this.pluginId)}/logs`, { params: this.lastId ? { after: this.lastId } : {} })
        if (Number.isInteger(data?.maxEntries) && data.maxEntries > 0) this.maxEntries = data.maxEntries
        this.addEntries(data?.entries)
      } catch (error) {
        console.error('Failed to load plugin logs', error)
      } finally {
        this.loading = false
      }
    },
    logReceived(data) {
      if (data?.pluginId !== this.pluginId) return
      this.addEntries([data.entry])
    },
    onScroll() {
      const container = this.$refs.container
      if (!container) return
      this.atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 20
    },
    scrollToBottom() {
      const container = this.$refs.container
      if (container) container.scrollTop = container.scrollHeight
    },
    async copyLogs() {
      const text = this.visibleEntries.map((entry) => `${entry.timestamp} ${entry.level.toUpperCase()}${entry.source === 'server' ? ' [server]' : ''} ${entry.message}`).join('\n')
      const copied = await this.$copyToClipboard(text)
      if (copied) this.$toast.success(this.$strings.ToastPluginLogsCopied)
      else this.$toast.error(this.$strings.ToastPluginLogsCopyFailed)
    },
    async clearLogs() {
      this.clearing = true
      try {
        await this.$axios.$delete(`/api/plugins/${encodeURIComponent(this.pluginId)}/logs`)
        this.entries = []
      } catch (error) {
        console.error('Failed to clear plugin logs', error)
        this.$toast.error(this.$strings.ToastPluginLogsClearFailed)
      } finally {
        this.clearing = false
      }
    },
    listen() {
      const socket = this.$root.socket
      if (!socket) return
      socket.on('plugin_log', this.logReceived)
      socket.emit('plugin_log_listen', this.pluginId)
    }
  },
  mounted() {
    // Listen first, so no line is missed between loading and listening. Lines received twice are added once.
    this.listen()
    this.loadEntries()
    // Lines logged while the socket was disconnected
    this.$eventBus.$on('plugins-updated', this.loadEntries)
  },
  beforeDestroy() {
    this.$eventBus.$off('plugins-updated', this.loadEntries)
    const socket = this.$root.socket
    if (!socket) return
    socket.emit('plugin_log_unlisten', this.pluginId)
    socket.off('plugin_log', this.logReceived)
  }
}
</script>

<style scoped>
.plugin-log-container {
  min-height: 120px;
  max-height: 400px;
}
</style>
