<template>
  <div class="w-full my-3" data-block="frame">
    <iframe ref="frame" :src="src" :title="title" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" class="w-full block border-0 bg-transparent" :style="{ height: height + 'px', colorScheme: 'dark' }" data-plugin-frame />
  </div>
</template>

<script>
// The iframe has the same color-scheme as plugin pages (_abs/style.css), so the browser keeps its background transparent

/** Methods a frame can call the plugin's routes with */
const REQUEST_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const MAX_PATH_LENGTH = 2000
const MAX_BODY_LENGTH = 1024 * 1024
const MAX_PENDING_REQUESTS = 20
const MAX_TOAST_LENGTH = 300
const TOAST_TYPES = ['info', 'success', 'warning', 'error']
const MIN_HEIGHT = 100
const MAX_HEIGHT = 20000
/** Pages of the web app a frame can open */
const NAVIGATE_REGEX = /^\/(item|author|library|collection|playlist|plugins)\/[A-Za-z0-9_\-/]{1,300}$/

/**
 * A plugin's HTML page in a sandboxed iframe, with a message bridge to the web app.
 *
 * The frame has an opaque origin (the "sandbox" attribute here and the server's sandbox Content-Security-Policy),
 * so it cannot read the web app's storage or make requests. It sends { type: 'ready', href } to this window.
 * Only a document at the page's signed URL, which other sites do not know, gets a MessageChannel port, and every
 * other message goes through that port. A site the frame navigates to cannot use the bridge.
 *
 * Through the port the frame can call the plugin's own API routes as the user, show toasts, resize itself,
 * open pages of the web app, and open http(s) links after the user confirms.
 */
export default {
  props: {
    url: {
      type: String,
      required: true
    },
    pluginId: {
      type: String,
      required: true
    },
    pageName: {
      type: String,
      required: true
    },
    title: {
      type: String,
      default: ''
    }
  },
  data() {
    return {
      height: 400,
      /** @type {MessagePort|null} */
      port: null,
      pendingRequests: 0,
      lastToastAt: 0
    }
  },
  computed: {
    src() {
      return `${this.$config?.routerBasePath || ''}${this.url}`
    },
    /** The frame's documents must be in this folder: the URL up to and including the token */
    allowedPrefix() {
      const absolute = new URL(this.src, window.location.href).href
      const tokenIndex = absolute.indexOf('/', absolute.indexOf(`/plugin-frames/${this.pluginId}/`) + `/plugin-frames/${this.pluginId}/`.length)
      return absolute.slice(0, tokenIndex + 1)
    },
    routesPath() {
      return `/api/plugins/${encodeURIComponent(this.pluginId)}/routes`
    },
    context() {
      const user = this.$store.state.user.user
      return {
        pluginId: this.pluginId,
        page: this.pageName,
        language: this.$languageCodes.current,
        user: user ? { id: user.id, username: user.username, type: user.type } : null
      }
    }
  },
  watch: {
    src() {
      this.closePort()
    },
    'context.language'() {
      this.postToFrame({ type: 'context', context: this.context })
    }
  },
  methods: {
    closePort() {
      if (this.port) {
        this.port.onmessage = null
        this.port.close()
      }
      this.port = null
      this.pendingRequests = 0
    },
    postToFrame(message) {
      if (this.port) this.port.postMessage({ absHost: 1, ...message })
    },
    /**
     * @param {MessageEvent} event a message sent to this window
     */
    onWindowMessage(event) {
      const frameWindow = this.$refs.frame?.contentWindow
      if (!frameWindow || event.source !== frameWindow) return
      const data = event.data
      if (!data || data.absFrame !== 1 || data.type !== 'ready') return
      // Other sites the frame was sent to do not know the token in the page's URL
      if (typeof data.href !== 'string' || !data.href.startsWith(this.allowedPrefix)) {
        console.warn('[PluginFrame] Ignoring a frame document that is not a file of the plugin')
        return
      }
      // A new document in the frame: the previous one's port is no longer used
      this.closePort()
      const channel = new MessageChannel()
      this.port = channel.port1
      const port = channel.port1
      port.onmessage = (portEvent) => this.onPortMessage(port, portEvent.data)
      frameWindow.postMessage({ absHost: 1, type: 'init', context: this.context }, '*', [channel.port2])
    },
    /**
     * @param {MessagePort} port
     * @param {*} data
     */
    onPortMessage(port, data) {
      if (port !== this.port || !data || data.absFrame !== 1) return
      switch (data.type) {
        case 'request':
          return this.handleRequest(port, data)
        case 'toast':
          return this.handleToast(data)
        case 'resize':
          return this.handleResize(data)
        case 'navigate':
          return this.handleNavigate(data)
        case 'openLink':
          return this.handleOpenLink(data)
      }
    },
    /**
     * @param {*} path from the frame
     * @returns {string|null} the API path of one of the plugin's routes, or null if the path is not one
     */
    getRoutePath(path) {
      if (typeof path !== 'string' || !path.startsWith('/') || path.length > MAX_PATH_LENGTH || path.includes('\\') || path.startsWith('//')) return null
      const url = new URL(`${this.routesPath}${path}`, 'http://plugin.invalid')
      // The URL parser resolves "..", also when it is encoded: what is left must still be in the plugin's routes
      if (url.origin !== 'http://plugin.invalid' || !(url.pathname === this.routesPath || url.pathname.startsWith(`${this.routesPath}/`))) return null
      return `${url.pathname}${url.search}`
    },
    async handleRequest(port, data) {
      const reply = (message) => {
        if (port === this.port) port.postMessage({ absHost: 1, type: 'response', id: data.id, ...message })
      }
      const method = typeof data.method === 'string' ? data.method.toUpperCase() : null
      const path = this.getRoutePath(data.path)
      if (!REQUEST_METHODS.includes(method) || !path) {
        return reply({ ok: false, status: 400, error: 'Plugin pages can only call the plugin\'s own routes, like abs.get("/reports")' })
      }
      let body = null
      if (data.body !== null && data.body !== undefined && method !== 'GET') {
        let json
        try {
          json = JSON.stringify(data.body)
        } catch {
          json = null
        }
        if (typeof json !== 'string' || json.length > MAX_BODY_LENGTH) return reply({ ok: false, status: 400, error: 'The request body must be JSON of at most 1 MB' })
        body = JSON.parse(json)
      }
      if (this.pendingRequests >= MAX_PENDING_REQUESTS) return reply({ ok: false, status: 429, error: 'Too many requests at once' })

      this.pendingRequests++
      try {
        const response = await this.$axios.request({ method, url: path, data: body ?? undefined })
        reply({ ok: true, status: response.status, body: response.data ?? null })
      } catch (error) {
        const status = error.response?.status || 0
        const responseData = error.response?.data
        const message = typeof responseData === 'string' && responseData ? responseData : responseData?.error || error.message || 'Request failed'
        reply({ ok: false, status, error: String(message).slice(0, 1000), body: typeof responseData === 'object' ? responseData : null })
      } finally {
        if (port === this.port) this.pendingRequests--
      }
    },
    handleToast(data) {
      if (typeof data.message !== 'string' || !data.message.trim()) return
      // One toast per half second, so a page cannot flood the screen
      const now = Date.now()
      if (now - this.lastToastAt < 500) return
      this.lastToastAt = now
      const kind = TOAST_TYPES.includes(data.kind) ? data.kind : 'info'
      this.$toast[kind](data.message.slice(0, MAX_TOAST_LENGTH))
    },
    handleResize(data) {
      if (typeof data.height !== 'number' || !Number.isFinite(data.height)) return
      this.height = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(data.height)))
    },
    handleNavigate(data) {
      if (typeof data.path !== 'string' || !NAVIGATE_REGEX.test(data.path) || data.path.includes('//') || data.path.split('/').includes('..')) return
      this.$router.push(data.path)
    },
    handleOpenLink(data) {
      let url
      try {
        url = new URL(data.url)
      } catch {
        return
      }
      if (!['http:', 'https:'].includes(url.protocol)) return
      this.$store.commit('globals/setConfirmPrompt', {
        message: this.$getString('MessagePluginOpenLink', [url.href.slice(0, 500)]),
        type: 'yesNo',
        callback: (confirmed) => {
          if (confirmed) window.open(url.href, '_blank', 'noopener,noreferrer')
        }
      })
    }
  },
  mounted() {
    window.addEventListener('message', this.onWindowMessage)
  },
  beforeDestroy() {
    window.removeEventListener('message', this.onWindowMessage)
    this.closePort()
  }
}
</script>
