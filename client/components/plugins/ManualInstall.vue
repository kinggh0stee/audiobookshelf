<template>
  <div class="border border-white/10 rounded-md px-4 py-3 mt-4">
    <p class="text-base font-semibold">{{ $strings.HeaderPluginInstallFromFile }}</p>
    <p class="text-sm text-gray-300 pt-1 pb-3">{{ $strings.MessagePluginInstallFromFileDescription }}</p>
    <div class="flex flex-wrap items-end gap-2">
      <form class="flex items-end grow max-w-2xl" @submit.prevent="submitUrl">
        <div class="grow">
          <ui-text-input-with-label v-model="url" :label="$strings.LabelPluginDownloadUrl" placeholder="https://example.com/my-plugin.zip" :disabled="!!loading || disabled" />
        </div>
        <ui-btn type="submit" class="ml-2" :loading="loading === 'url'" :disabled="!!loading || disabled || !url.trim()">{{ $strings.ButtonLoadPlugin }}</ui-btn>
      </form>
      <input ref="fileInput" type="file" accept=".zip,application/zip" class="hidden" data-testid="plugin-zip-input" @change="fileChanged" />
      <ui-btn type="button" :loading="loading === 'file'" :disabled="!!loading || disabled" @click.stop="chooseFile">{{ $strings.ButtonUploadPluginZip }}</ui-btn>
    </div>
  </div>
</template>

<script>
/**
 * Lets the root user upload a plugin zip, or enter a link to one.
 * The server unpacks and checks the plugin without installing it, and this emits "staged" with what it found,
 * so the page can ask the user to install it. Emits "loading" with true or false while it works.
 */
export default {
  props: {
    disabled: Boolean
  },
  data() {
    return {
      url: '',
      /** @type {'url'|'file'|null} */
      loading: null
    }
  },
  watch: {
    loading(loading) {
      this.$emit('loading', !!loading)
    }
  },
  methods: {
    getErrorMessage(error) {
      const data = error.response?.data
      return typeof data === 'string' && data ? data : this.$strings.ToastFailedToUpdate
    },
    async stage(type, request) {
      if (this.loading || this.disabled) return
      this.loading = type
      try {
        const data = await request()
        this.$emit('staged', data.staged)
        return true
      } catch (error) {
        console.error('Failed to load plugin', error)
        this.$toast.error(this.getErrorMessage(error))
        return false
      } finally {
        this.loading = null
      }
    },
    async submitUrl() {
      const url = this.url.trim()
      if (!url) return
      const staged = await this.stage('url', () => this.$axios.$post('/api/plugins/install/url', { url }))
      if (staged) this.url = ''
    },
    chooseFile() {
      if (this.$refs.fileInput) this.$refs.fileInput.click()
    },
    async fileChanged(event) {
      const file = event.target?.files?.[0]
      // Choosing the same file again should work
      event.target.value = ''
      if (!file) return
      const form = new FormData()
      form.append('file', file)
      await this.stage('file', () => this.$axios.$post('/api/plugins/install/upload', form))
    }
  }
}
</script>
