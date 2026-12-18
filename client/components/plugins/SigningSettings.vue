<template>
  <div>
    <p class="text-sm text-gray-200 mb-4">{{ $strings.MessagePluginSigningDescription }}</p>

    <div class="flex items-center py-2">
      <ui-toggle-switch :value="settings.requireSignatures" :label="$strings.LabelPluginRequireSignatures" :disabled="!canManage || busy" @input="setRequireSignatures" />
      <p class="pl-4 text-base">{{ $strings.LabelPluginRequireSignatures }}</p>
    </div>
    <p class="text-sm text-gray-300 mb-6">{{ $strings.MessagePluginRequireSignaturesHelp }}</p>

    <h2 class="text-lg font-semibold mb-1">{{ $strings.LabelPluginTrustedKeys }}</h2>
    <p class="text-sm text-gray-300 mb-4">{{ $strings.MessagePluginTrustedKeysHelp }}</p>
    <form v-if="canManage" class="flex flex-wrap items-end gap-2 mb-6" @submit.prevent="addKey">
      <div class="w-48 max-w-full">
        <ui-text-input-with-label v-model="newName" :label="$strings.LabelName" :disabled="busy" />
      </div>
      <div class="grow max-w-xl">
        <ui-text-input-with-label v-model="newPublicKey" :label="$strings.LabelPluginPublicKey" placeholder="1PoO/xa9UZPedDVc0R3E981sSWehQzsIPKAEZqcG1Q8=" :disabled="busy" />
      </div>
      <ui-btn type="submit" :loading="processing === 'add'" :disabled="busy || !newName.trim() || !newPublicKey.trim()">{{ $strings.ButtonAdd }}</ui-btn>
    </form>

    <p v-if="!settings.trustedKeys.length" class="text-center text-gray-300 py-8">{{ $strings.MessageNoPluginTrustedKeys }}</p>
    <div v-else>
      <div v-for="key in settings.trustedKeys" :key="key.publicKey" class="flex items-start px-3 py-3 border-b border-white/10">
        <span class="material-symbols text-2xl mr-3 mt-0.5 text-success">verified_user</span>
        <div class="grow min-w-0">
          <div class="flex items-center flex-wrap gap-x-2 gap-y-1">
            <p class="text-base font-semibold break-words">{{ key.name }}</p>
            <p class="text-sm text-gray-300 font-mono">{{ key.keyId }}</p>
          </div>
          <p class="text-xs text-gray-400 pt-1 font-mono break-all">{{ key.publicKey }}</p>
        </div>
        <ui-btn v-if="canManage" small color="bg-error" class="ml-2 shrink-0" :loading="processing === key.keyId" :disabled="busy" @click.stop="removeKey(key)">{{ $strings.ButtonRemove }}</ui-btn>
      </div>
    </div>
  </div>
</template>

<script>
/**
 * Plugin signing settings: whether plugins must be signed, and the publisher keys the root user trusts.
 * Changes are root only. Emits updated with the settings the server returned.
 */
export default {
  props: {
    /** From GET /api/plugins/signing */
    settings: {
      type: Object,
      required: true
    },
    canManage: Boolean,
    disabled: Boolean
  },
  data() {
    return {
      newName: '',
      newPublicKey: '',
      /** 'require', 'add' or the key id being removed */
      processing: null
    }
  },
  computed: {
    busy() {
      return this.disabled || !!this.processing
    }
  },
  methods: {
    async request(processing, send, successMessage) {
      if (this.processing) return false
      this.processing = processing
      try {
        this.$emit('updated', await send())
        if (successMessage) this.$toast.success(successMessage)
        return true
      } catch (error) {
        console.error('Failed to update plugin signing settings', error)
        const data = error.response?.data
        this.$toast.error(typeof data === 'string' && data ? data : this.$strings.ToastFailedToUpdate)
        return false
      } finally {
        this.processing = null
      }
    },
    setRequireSignatures(requireSignatures) {
      return this.request('require', () => this.$axios.$patch('/api/plugins/signing', { requireSignatures }), null)
    },
    async addKey() {
      const added = await this.request('add', () => this.$axios.$post('/api/plugins/signing/keys', { name: this.newName.trim(), publicKey: this.newPublicKey.trim() }), this.$strings.ToastPluginTrustedKeyAdded)
      if (added) {
        this.newName = ''
        this.newPublicKey = ''
      }
    },
    removeKey(key) {
      this.$store.commit('globals/setConfirmPrompt', {
        message: this.$getString('MessageConfirmRemovePluginTrustedKey', [key.name, key.keyId]),
        type: 'yesNo',
        yesButtonText: this.$strings.ButtonRemove,
        yesButtonColor: 'error',
        callback: (confirmed) => {
          if (confirmed) this.request(key.keyId, () => this.$axios.$delete(`/api/plugins/signing/keys/${encodeURIComponent(key.keyId.replace(/ /g, ''))}`), this.$strings.ToastPluginTrustedKeyRemoved)
        }
      })
    }
  }
}
</script>
