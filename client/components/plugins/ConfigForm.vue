<template>
  <form @submit.prevent="submitForm">
    <p v-if="description" class="text-gray-200 mb-2 whitespace-pre-line">{{ description }}</p>
    <plugins-form-fields ref="formFields" v-model="newConfig" :form-fields="formFields" :secrets-set="secretsSet" :id-prefix="idPrefix" :disabled="saving || disabled" />

    <div class="flex items-center justify-between pt-4">
      <ui-btn :disabled="saving || !hasUpdates" type="button" @click="resetChanges">{{ $strings.ButtonReset }}</ui-btn>
      <ui-btn :loading="saving" :disabled="!hasUpdates || disabled" type="submit">{{ $strings.ButtonSave }}</ui-btn>
    </div>
  </form>
</template>

<script>
import { getFormDefaults, isSameValue } from '@/plugins/pluginForms'

/**
 * Settings form of a plugin: the admin settings ("config") or a user's own settings ("userConfig").
 * Emits "saved" with the server response after a save.
 */
export default {
  props: {
    /** Translated form fields */
    formFields: {
      type: Array,
      default: () => []
    },
    description: {
      type: String,
      default: null
    },
    /** Saved values, without passwords */
    config: {
      type: Object,
      default: () => null
    },
    /** Password fields with a saved value */
    secretsSet: {
      type: Array,
      default: () => []
    },
    /** POST endpoint that takes { config } */
    saveUrl: {
      type: String,
      required: true
    },
    idPrefix: {
      type: String,
      default: 'plugin-config'
    },
    disabled: Boolean
  },
  data() {
    return {
      saving: false,
      newConfig: {}
    }
  },
  computed: {
    valueFields() {
      return this.formFields.filter((field) => field.type !== 'section')
    },
    savedValues() {
      const config = this.config || {}
      const values = getFormDefaults(this.formFields)
      for (const field of this.valueFields) {
        if (field.type === 'password') {
          // The server never sends saved passwords. An empty value keeps the saved one.
          values[field.name] = ''
        } else if (Object.prototype.hasOwnProperty.call(config, field.name) && config[field.name] !== undefined) {
          values[field.name] = JSON.parse(JSON.stringify(config[field.name]))
        }
      }
      return values
    },
    hasUpdates() {
      return this.valueFields.some((field) => !isSameValue(this.newConfig[field.name], this.savedValues[field.name]))
    }
  },
  methods: {
    resetChanges() {
      this.newConfig = JSON.parse(JSON.stringify(this.savedValues))
    },
    async submitForm() {
      if (this.saving || this.disabled) return
      if (this.$refs.formFields.validate().length) {
        this.$toast.error(this.$strings.ToastPluginFormInvalid)
        return
      }
      this.saving = true
      try {
        const data = await this.$axios.$post(this.saveUrl, { config: this.newConfig })
        this.$emit('saved', data)
        // Show the values as the server saved them
        await this.$nextTick()
        this.resetChanges()
        this.$toast.success(data?.message || this.$strings.ToastPluginConfigSaved)
      } catch (error) {
        console.error('Failed to save plugin settings', error)
        const message = typeof error.response?.data === 'string' && error.response.data ? error.response.data : this.$strings.ToastPluginConfigSaveFailed
        this.$toast.error(message)
      } finally {
        this.saving = false
      }
    }
  },
  mounted() {
    this.resetChanges()
  }
}
</script>
