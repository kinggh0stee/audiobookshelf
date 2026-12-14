<template>
  <modals-modal ref="modal" v-model="show" name="plugin-extension" :width="600" :height="'unset'" :processing="processing">
    <template #outer>
      <div class="absolute top-0 left-0 p-5 w-2/3 overflow-hidden">
        <p class="text-3xl text-white truncate">{{ title }}</p>
      </div>
    </template>
    <form v-if="extension" @submit.prevent="submitForm">
      <div class="px-4 w-full text-sm py-6 rounded-lg bg-bg shadow-lg border border-black-300 overflow-y-auto overflow-x-hidden" style="max-height: 80vh">
        <div class="w-full px-4 py-2">
          <p class="text-xs text-gray-400 mb-2">{{ pluginExtension.pluginName }}</p>
          <p v-if="prompt.message" class="text-base mb-4 whitespace-pre-line">{{ prompt.message }}</p>
          <plugins-form-fields v-if="formFields.length" ref="formFields" v-model="formValues" :form-fields="formFields" :id-prefix="`plugin-prompt-${extension.name}`" :disabled="processing" />
          <div class="flex px-1 pt-4">
            <ui-btn type="button" @click="show = false">{{ $strings.ButtonCancel }}</ui-btn>
            <div class="grow" />
            <ui-btn color="bg-success" type="submit" :loading="processing">{{ $strings.ButtonSubmit }}</ui-btn>
          </div>
        </div>
      </div>
    </form>
  </modals-modal>
</template>

<script>
import pluginExtensionsMixin from '@/mixins/pluginExtensions'
import { getFormDefaults } from '@/plugins/pluginForms'

/**
 * Prompt shown for plugin extensions that define a "prompt" (a message to confirm and/or form fields)
 */
export default {
  mixins: [pluginExtensionsMixin],
  props: {
    value: Boolean,
    /** { pluginId, pluginName, extension } from store getter getPluginExtensions, with translated text */
    pluginExtension: {
      type: Object,
      default: () => null
    },
    /** Id of the entity the extension target is for, e.g. the library item id */
    entityId: String
  },
  data() {
    return {
      processing: false,
      formValues: {}
    }
  },
  watch: {
    show: {
      handler(newVal) {
        if (newVal) {
          this.init()
        }
      }
    }
  },
  computed: {
    show: {
      get() {
        return this.value
      },
      set(val) {
        this.$emit('input', val)
      }
    },
    extension() {
      return this.pluginExtension?.extension || null
    },
    prompt() {
      return this.extension?.prompt || {}
    },
    formFields() {
      return this.prompt.formFields || []
    },
    title() {
      return this.extension?.label || ''
    }
  },
  methods: {
    init() {
      this.formValues = getFormDefaults(this.formFields)
    },
    async submitForm() {
      if (this.processing) return
      if (this.$refs.formFields && this.$refs.formFields.validate().length) {
        this.$toast.error(this.$strings.ToastPluginFormInvalid)
        return
      }
      this.processing = true
      const success = await this.runPluginExtensionAction(this.pluginExtension, this.entityId, this.formValues)
      this.processing = false
      if (success) {
        this.show = false
      }
    }
  }
}
</script>
