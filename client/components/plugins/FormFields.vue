<template>
  <div class="w-full">
    <template v-for="entry in shownEntries">
      <div v-if="entry.field.type === 'section'" :key="entry.key" class="w-full pt-3 pb-1" :class="entry.isFirst ? '' : 'mt-3 border-t border-white/10'">
        <p class="text-base font-semibold px-1">{{ entry.field.label }}</p>
        <p v-if="entry.field.description" class="text-xs text-gray-300 px-1 pt-1">{{ entry.field.description }}</p>
      </div>
      <div v-else :key="entry.key" class="w-full py-2" :data-field="entry.field.name">
        <div v-if="entry.field.type === 'checkbox'" class="flex items-center px-1">
          <ui-toggle-switch :labeledBy="fieldId(entry.field)" :value="!!value[entry.field.name]" :disabled="disabled" @input="updateValue(entry.field, $event)" />
          <p :id="fieldId(entry.field)" class="pl-4">{{ fieldLabel(entry.field) }}</p>
        </div>
        <ui-textarea-with-label v-else-if="entry.field.type === 'textarea'" :value="value[entry.field.name]" :label="fieldLabel(entry.field)" :rows="3" :disabled="disabled" @input="updateValue(entry.field, $event)" />
        <ui-multi-select v-else-if="entry.field.type === 'tags'" :value="listValue(entry.field)" :items="[]" :label="fieldLabel(entry.field)" :disabled="disabled" @input="updateValue(entry.field, $event)" />
        <div v-else-if="isMultiValue(entry.field)" :class="disabled ? 'pointer-events-none opacity-60' : ''">
          <ui-multi-select-dropdown :value="listValue(entry.field)" :items="pickerItems(entry.field)" :label="fieldLabel(entry.field)" @input="updateValue(entry.field, $event)" />
        </div>
        <ui-dropdown v-else-if="isPicker(entry.field)" :value="pickerValue(entry.field)" :label="fieldLabel(entry.field)" :items="dropdownItems(entry.field)" :disabled="disabled" @input="updateValue(entry.field, $event)" />
        <div v-else-if="entry.field.type === 'password' && isSecretSet(entry.field)" class="flex items-end">
          <div class="grow">
            <ui-text-input-with-label :value="value[entry.field.name] || ''" :label="fieldLabel(entry.field)" :placeholder="value[entry.field.name] === null ? $strings.MessagePluginSecretWillBeCleared : $strings.MessagePluginSecretSaved" type="password" :disabled="disabled" @input="updateValue(entry.field, $event)" />
          </div>
          <ui-btn v-if="value[entry.field.name] !== null" type="button" small class="ml-2 mb-0.5" :disabled="disabled" @click="updateValue(entry.field, null)">{{ $strings.ButtonClear }}</ui-btn>
        </div>
        <ui-text-input-with-label v-else :value="value[entry.field.name]" :label="fieldLabel(entry.field)" :placeholder="entry.field.placeholder || undefined" :type="inputType(entry.field)" :min="entry.field.type === 'number' ? entry.field.min : undefined" :disabled="disabled" @input="updateValue(entry.field, $event)" />
        <p v-if="entry.field.description" class="text-xs text-gray-300 px-1 pt-1">{{ entry.field.description }}</p>
        <p v-if="showErrors && fieldErrors[entry.field.name]" class="text-xs text-error px-1 pt-1" role="alert">{{ fieldErrors[entry.field.name] }}</p>
      </div>
    </template>
  </div>
</template>

<script>
import { getFieldError, getShownFields, isMultiValueField } from '@/plugins/pluginForms'

/**
 * Renders plugin form fields from a plugin manifest (plugin "config", "userConfig" and extension "prompt" forms).
 * v-model is an object keyed by field name. Pass translated fields (see translateFormFields).
 *
 * Fields with "showIf" and sections show and hide like on the server, which ignores hidden fields.
 * Call validate() before submitting: it shows the errors next to the fields and returns them.
 */
export default {
  props: {
    value: {
      type: Object,
      default: () => ({})
    },
    formFields: {
      type: Array,
      default: () => []
    },
    idPrefix: {
      type: String,
      default: 'plugin-field'
    },
    /**
     * Names of password fields with a saved value. The server never sends saved passwords:
     * an empty value keeps the saved password and null removes it.
     */
    secretsSet: {
      type: Array,
      default: () => []
    },
    disabled: Boolean
  },
  data() {
    return {
      showErrors: false,
      users: []
    }
  },
  computed: {
    shownEntries() {
      const shown = getShownFields(this.formFields, this.value)
      return shown.map((field, index) => ({
        field,
        isFirst: index === 0,
        key: field.type === 'section' ? `section-${this.formFields.indexOf(field)}` : field.name
      }))
    },
    fieldErrors() {
      const errors = {}
      for (const { field } of this.shownEntries) {
        const error = getFieldError(field, this.value[field.name], { hasSavedValue: this.isSecretSet(field) })
        if (error) errors[field.name] = this.$getString(error.key, error.subs || [])
      }
      return errors
    },
    libraryItems() {
      return (this.$store.state.libraries.libraries || []).map((library) => ({ value: library.id, text: library.name }))
    },
    hasUserFields() {
      return this.formFields.some((field) => field.type === 'user')
    }
  },
  methods: {
    /**
     * Show errors next to the fields from now on
     *
     * @returns {string[]} errors of the fields that are shown, empty if the form can be sent
     */
    validate() {
      this.showErrors = true
      return Object.values(this.fieldErrors)
    },
    fieldId(field) {
      return `${this.idPrefix}-${field.name}`
    },
    isSecretSet(field) {
      return field.type === 'password' && this.secretsSet.includes(field.name)
    },
    isMultiValue(field) {
      return isMultiValueField(field)
    },
    isPicker(field) {
      return ['select', 'library', 'user'].includes(field.type)
    },
    fieldLabel(field) {
      return field.required ? `${field.label} *` : field.label
    },
    inputType(field) {
      if (field.type === 'password' || field.type === 'number') return field.type
      return 'text'
    },
    listValue(field) {
      const value = this.value[field.name]
      return Array.isArray(value) ? value : []
    },
    pickerValue(field) {
      const value = this.value[field.name]
      return value === null || value === undefined ? '' : value
    },
    pickerItems(field) {
      if (field.type === 'library') return this.libraryItems
      if (field.type === 'user') return this.users
      return (field.options || []).map((opt) => ({ value: opt.value, text: opt.label }))
    },
    dropdownItems(field) {
      const items = this.pickerItems(field)
      // Optional fields can be emptied again
      if (field.required || items.some((item) => item.value === '')) return items
      return [{ value: '', text: this.$strings.LabelPluginFieldNone }, ...items]
    },
    updateValue(field, val) {
      let newVal = val
      if (field.type === 'number') {
        newVal = val === '' || val === null || val === undefined ? null : Number(val)
      } else if (this.isPicker(field) && !this.isMultiValue(field) && val === '') {
        newVal = null
      }
      this.$emit('input', { ...this.value, [field.name]: newVal })
    },
    async loadUsers() {
      if (!this.hasUserFields || !this.$store.getters['user/getIsAdminOrUp']) return
      const data = await this.$axios.$get('/api/users').catch((error) => {
        console.error('Failed to load users', error)
        return null
      })
      this.users = (data?.users || []).map((user) => ({ value: user.id, text: user.username }))
    }
  },
  mounted() {
    this.loadUsers()
  }
}
</script>
