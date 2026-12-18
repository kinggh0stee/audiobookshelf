<template>
  <div class="flex items-start px-3 py-3 border-b border-white/10">
    <span class="material-symbols text-2xl mr-3 mt-0.5 text-gray-300">extension</span>
    <div class="grow min-w-0">
      <div class="flex items-center flex-wrap gap-x-2 gap-y-1">
        <p class="text-base font-semibold">{{ plugin.name }}</p>
        <p v-if="plugin.latestVersion" class="text-sm text-gray-300">v{{ plugin.latestVersion }}</p>
        <span v-if="plugin.installed" class="text-xs rounded-full px-2 py-0.5 border border-success/60 text-success">{{ $getString('LabelPluginInstalledVersion', [plugin.installed.version]) }}</span>
        <span v-if="plugin.updateAvailable" class="text-xs rounded-full px-2 py-0.5 border border-info/60 text-info">{{ $getString('LabelPluginUpdateAvailable', [plugin.latestVersion]) }}</span>
      </div>
      <p class="text-sm text-gray-400">{{ subtitle }}</p>
      <p v-if="plugin.description" class="text-sm text-gray-200 pt-1">{{ plugin.description }}</p>
      <p v-if="signingKeyText" class="flex items-center text-sm pt-1 break-words" :class="signingKeyClass">
        <span class="material-symbols text-base mr-1">{{ isTrustedKey ? 'verified_user' : 'shield' }}</span
        >{{ signingKeyText }}
      </p>

      <div v-if="documentationUrl || repositoryUrl" class="flex flex-wrap items-center pt-1 text-sm">
        <a v-if="documentationUrl" :href="documentationUrl" target="_blank" rel="noopener noreferrer" class="flex items-center text-blue-400 hover:underline mr-6"><span class="material-symbols text-base mr-1">menu_book</span>{{ $strings.LabelDocumentation }}</a>
        <a v-if="repositoryUrl" :href="repositoryUrl" target="_blank" rel="noopener noreferrer" class="flex items-center text-blue-400 hover:underline"><span class="material-symbols text-base mr-1">code</span>{{ $strings.LabelRepository }}</a>
      </div>

      <p v-if="plugin.installConflict" class="text-sm text-warning pt-1">{{ plugin.installConflict }}</p>

      <div v-if="plugin.releases.length" class="flex flex-wrap items-center gap-2 pt-2">
        <div class="w-64 max-w-full">
          <ui-dropdown v-model="selectedVersion" :items="versionItems" small :disabled="disabled" />
        </div>
        <ui-btn v-if="canManage" small :color="installButtonColor" :loading="processing" :disabled="disabled || !canInstall" @click.stop="$emit('install', plugin, selectedVersion, installButtonText)">{{ installButtonText }}</ui-btn>
      </div>
      <template v-if="selectedRelease">
        <p v-if="selectedRelease.incompatibility" class="text-sm text-error pt-1">{{ selectedRelease.incompatibility }}</p>
        <plugins-permissions class="pt-1" :permissions="selectedRelease.permissions || null" />
        <p v-if="releasedAtText" class="text-xs text-gray-400 pt-1">{{ $getString('LabelPluginReleasedAt', [releasedAtText]) }}</p>
        <p v-if="selectedRelease.changelog" class="text-sm text-gray-300 pt-1 whitespace-pre-line break-words max-h-40 overflow-y-auto">{{ selectedRelease.changelog }}</p>
      </template>
    </div>
  </div>
</template>

<script>
import { describeSigningKey, getTrustedKeyName } from '@/plugins/pluginSigning'

/**
 * A plugin from a plugin repository on the plugins page.
 * Emits install with the plugin, the selected version and the text of the install button.
 */
export default {
  props: {
    /** Plugin from GET /api/plugins/catalog */
    plugin: {
      type: Object,
      required: true
    },
    repositoryName: {
      type: String,
      default: null
    },
    /** Publisher keys the root user trusts, from GET /api/plugins/signing */
    trustedKeys: {
      type: Array,
      default: () => []
    },
    /** Installs are root only */
    canManage: Boolean,
    processing: Boolean,
    disabled: Boolean
  },
  data() {
    return {
      selectedVersion: null
    }
  },
  watch: {
    'plugin.latestVersion': {
      immediate: true,
      handler() {
        this.selectedVersion = this.plugin.latestVersion || this.plugin.releases[0]?.version || null
      }
    }
  },
  computed: {
    /** The repository lists the key its releases are signed with. The server checks it when installing. */
    signingKeyText() {
      return this.plugin.signingKey ? describeSigningKey(this.plugin.signingKey, this.trustedKeys, this) : null
    },
    isTrustedKey() {
      return !!this.plugin.signingKey && !!getTrustedKeyName(this.plugin.signingKey.publicKey, this.trustedKeys)
    },
    signingKeyClass() {
      return this.isTrustedKey ? 'text-success' : 'text-gray-200'
    },
    subtitle() {
      return [this.plugin.owner, this.repositoryName].filter(Boolean).join(' · ')
    },
    documentationUrl() {
      return this.safeUrl(this.plugin.documentationUrl)
    },
    repositoryUrl() {
      return this.safeUrl(this.plugin.repositoryUrl)
    },
    selectedRelease() {
      return this.plugin.releases.find((release) => release.version === this.selectedVersion) || null
    },
    versionItems() {
      return this.plugin.releases.map((release) => {
        let text = `v${release.version}`
        if (release.incompatibility) text = this.$getString('LabelPluginVersionNotCompatible', [text])
        else if (release.version === this.plugin.latestVersion) text = this.$getString('LabelPluginVersionLatest', [text])
        return { value: release.version, text }
      })
    },
    releasedAtText() {
      const releasedAt = this.selectedRelease?.releasedAt
      if (!releasedAt) return null
      const time = Date.parse(releasedAt)
      if (isNaN(time)) return releasedAt
      return this.$formatDate(time, this.$store.getters['getServerSetting']('dateFormat'))
    },
    /**
     * The server compares versions with semver
     * @returns {number|null} 1 when the selected version is newer than the installed one, 0 the same, -1 older, null when not installed
     */
    installedComparison() {
      if (!this.plugin.installed || !this.selectedRelease) return null
      return this.selectedRelease.installedComparison ?? null
    },
    installButtonText() {
      if (!this.plugin.installed) return this.$strings.ButtonInstall
      if (this.installedComparison === 0) return this.$strings.ButtonReinstall
      if (this.installedComparison > 0) return this.$strings.ButtonUpdate
      return this.$strings.ButtonInstall
    },
    installButtonColor() {
      // A disabled green button still looks like the next step
      if (!this.canInstall) return 'bg-primary'
      return !this.plugin.installed || this.installedComparison > 0 ? 'bg-success' : 'bg-primary'
    },
    canInstall() {
      return !!this.selectedRelease && !this.selectedRelease.incompatibility && !this.plugin.installConflict
    }
  },
  methods: {
    safeUrl(url) {
      return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null
    }
  }
}
</script>
