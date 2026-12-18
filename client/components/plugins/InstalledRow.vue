<template>
  <div class="flex items-start px-3 py-3 border-b border-white/10">
    <span class="material-symbols text-2xl mr-3 mt-0.5" :class="iconClass">{{ plugin.status === 'running' ? 'extension' : 'extension_off' }}</span>
    <div class="grow min-w-0">
      <div class="flex items-center flex-wrap gap-x-2 gap-y-1">
        <nuxt-link v-if="settingsPath" :to="settingsPath" class="text-base font-semibold hover:underline">{{ plugin.name }}</nuxt-link>
        <p v-else class="text-base font-semibold">{{ plugin.name }}</p>
        <p v-if="plugin.version" class="text-sm text-gray-300">v{{ plugin.version }}</p>
        <span class="text-xs rounded-full px-2 py-0.5 border" :class="statusClass">{{ statusText }}</span>
        <span v-if="update" class="text-xs rounded-full px-2 py-0.5 border border-info/60 text-info">{{ $getString('LabelPluginUpdateAvailable', [update.latestVersion]) }}</span>
      </div>
      <p v-if="plugin.owner" class="text-sm text-gray-400">{{ plugin.owner }}</p>
      <p v-if="plugin.description" class="text-sm text-gray-200 pt-1">{{ plugin.description }}</p>
      <p v-if="plugin.status === 'failed' && plugin.error" class="text-sm text-error pt-1 break-words whitespace-pre-line">{{ plugin.error }}</p>
      <p v-else-if="plugin.status === 'restarting' && plugin.error" class="text-sm text-warning pt-1 break-words whitespace-pre-line">{{ plugin.error }}</p>
      <p v-if="plugin.status === 'awaitingApproval'" class="text-sm text-warning pt-1">{{ plugin.wasApproved ? $strings.MessagePluginFilesChanged : $strings.MessagePluginNeedsApproval }}</p>
      <plugins-permissions v-if="plugin.permissions" class="pt-1" :permissions="plugin.permissions" :config-fields="configFields" />
      <p v-if="signatureInfo" class="flex items-center text-sm pt-1 break-words" :class="signatureClass">
        <span class="material-symbols text-base mr-1">{{ signatureInfo.icon }}</span
        >{{ signatureInfo.text }}
      </p>
      <p v-if="pinnedKeyText" class="text-sm text-warning pt-1">{{ pinnedKeyText }}</p>
      <p class="text-xs text-gray-400 pt-1">{{ sourceText }}</p>
      <p class="text-xs text-gray-400 pt-0.5 font-mono break-all">{{ plugin.path }}</p>
      <div v-if="actions.length" class="flex flex-wrap gap-2 pt-2">
        <ui-btn v-for="action in actions" :key="action.name" small :color="action.color" :loading="processing === action.name" :disabled="disabled" @click.stop="$emit(action.name, plugin)">{{ action.text }}</ui-btn>
      </div>
    </div>
    <nuxt-link v-if="settingsPath" :to="settingsPath" :aria-label="$strings.HeaderSettings" class="material-symbols text-xl text-gray-300 hover:text-white self-center ml-2">chevron_right</nuxt-link>
  </div>
</template>

<script>
import { describeSignature, describeSigningKey, SIGNATURE_TONE_CLASSES } from '@/plugins/pluginSigning'

/**
 * An installed plugin on the plugins page.
 * Emits update, enable, reload, disable and uninstall with the plugin.
 */
export default {
  props: {
    /** Plugin from GET /api/plugins */
    plugin: {
      type: Object,
      required: true
    },
    /** Plugin from the catalog when a newer version can be installed */
    update: {
      type: Object,
      default: null
    },
    /** Publisher keys the root user trusts, from GET /api/plugins/signing */
    trustedKeys: {
      type: Array,
      default: () => []
    },
    /** Lifecycle actions are root only */
    canManage: Boolean,
    /** Name of the action in progress for this plugin */
    processing: {
      type: String,
      default: null
    },
    disabled: Boolean
  },
  computed: {
    status() {
      return this.plugin.status
    },
    signatureInfo() {
      return describeSignature(this.plugin.signature, this.trustedKeys, this)
    },
    signatureClass() {
      return SIGNATURE_TONE_CLASSES[this.signatureInfo.tone]
    },
    /** The installed files are not signed with the key that signed the approved version */
    pinnedKeyText() {
      const pinned = this.plugin.signingKey
      if (!pinned || this.plugin.signature?.publicKey === pinned.publicKey) return null
      return this.$getString('MessagePluginPinnedKey', [describeSigningKey(pinned, this.trustedKeys, this)])
    },
    settingsPath() {
      // Settings are stored in the plugin's database record, which exists once it was enabled
      if (!this.plugin.id || !this.plugin.hasRecord) return null
      return `/config/plugins/${encodeURIComponent(this.plugin.id)}`
    },
    iconClass() {
      if (this.status === 'running') return 'text-success'
      if (this.status === 'failed') return 'text-error'
      if (this.status === 'awaitingApproval' || this.status === 'restarting') return 'text-warning'
      return 'text-gray-400'
    },
    statusText() {
      const strings = {
        running: this.$strings.LabelPluginStatusRunning,
        starting: this.$strings.LabelPluginStatusStarting,
        disabled: this.$strings.LabelPluginStatusDisabled,
        awaitingApproval: this.$strings.LabelPluginStatusAwaitingApproval,
        failed: this.$strings.LabelPluginStatusFailed,
        restarting: this.$strings.LabelPluginStatusRestarting
      }
      return strings[this.status] || this.status
    },
    statusClass() {
      if (this.status === 'running') return 'border-success/60 text-success'
      if (this.status === 'failed') return 'border-error/60 text-error'
      if (this.status === 'awaitingApproval' || this.status === 'restarting') return 'border-warning/60 text-warning'
      return 'border-white/20 text-gray-300'
    },
    configFields() {
      return this.plugin.manifest?.config?.formFields || []
    },
    sourceText() {
      if (this.plugin.isDev) return this.$strings.LabelPluginSourceDev
      const source = this.plugin.source
      if (source?.type === 'repository') return this.$getString('LabelPluginSourceRepository', [source.repositoryName])
      if (source?.type === 'url') return this.$getString('LabelPluginSourceRepository', [source.url])
      if (source?.type === 'file') return this.$getString('LabelPluginSourceFile', [source.filename])
      return this.$strings.LabelPluginSourceManual
    },
    actions() {
      // Plugins without a valid manifest have no id: fix the files and reload all plugins
      if (!this.canManage || !this.plugin.id || this.status === 'starting') return []
      const actions = []
      if (this.update) actions.push({ name: 'update', text: this.$strings.ButtonUpdate, color: 'bg-success' })
      if (this.status === 'awaitingApproval') actions.push({ name: 'enable', text: this.$strings.ButtonApproveAndEnable, color: 'bg-success' })
      else if (this.status === 'disabled') actions.push({ name: 'enable', text: this.$strings.ButtonEnable, color: 'bg-success' })
      if (['running', 'failed', 'restarting'].includes(this.status)) actions.push({ name: 'reload', text: this.$strings.ButtonReload, color: 'bg-primary' })
      if (['running', 'restarting'].includes(this.status) || (this.status === 'failed' && this.plugin.isEnabled)) actions.push({ name: 'disable', text: this.$strings.ButtonDisable, color: 'bg-primary' })
      if (!this.plugin.isDev) actions.push({ name: 'uninstall', text: this.$strings.ButtonUninstall, color: 'bg-error' })
      return actions
    }
  }
}
</script>
