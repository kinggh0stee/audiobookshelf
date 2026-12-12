<template>
  <div class="w-full">
    <div v-for="field in formFields" :key="field.name" class="w-full py-2">
      <div v-if="field.type === 'checkbox'" class="flex items-center px-1">
        <ui-toggle-switch :labeledBy="fieldId(field)" :value="!!value[field.name]" :disabled="disabled" @input="updateValue(field, $event)" />
        <p :id="fieldId(field)" class="pl-4">{{ fieldLabel(field) }}</p>
      </div>
      <ui-textarea-with-label v-else-if="field.type === 'textarea'" :value="value[field.name]" :label="fieldLabel(field)" :rows="3" :disabled="disabled" @input="updateValue(field, $event)" />
      <ui-dropdown v-else-if="field.type === 'select'" :value="value[field.name]" :label="fieldLabel(field)" :items="selectItems(field)" :disabled="disabled" @input="updateValue(field, $event)" />
      <ui-text-input-with-label v-else :value="value[field.name]" :label="fieldLabel(field)" :placeholder="field.placeholder || undefined" :type="inputType(field)" :disabled="disabled" @input="updateValue(field, $event)" />
      <p v-if="field.description" class="text-xs text-gray-300 px-1 pt-1">{{ field.description }}</p>
    </div>
  </div>
</template>

<script>
/**
 * Renders plugin form fields from a plugin manifest
 * (plugin config "formFields" and extension "prompt.formFields").
 * v-model is an object keyed by field name.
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
    disabled: Boolean
  },
  methods: {
    fieldId(field) {
      return `${this.idPrefix}-${field.name}`
    },
    fieldLabel(field) {
      return field.required ? `${field.label} *` : field.label
    },
    inputType(field) {
      if (field.type === 'password' || field.type === 'number') return field.type
      return 'text'
    },
    selectItems(field) {
      return (field.options || []).map((opt) => ({ value: opt.value, text: opt.label }))
    },
    updateValue(field, val) {
      let newVal = val
      if (field.type === 'number') {
        newVal = val === '' || val === null || val === undefined ? null : Number(val)
      }
      this.$emit('input', { ...this.value, [field.name]: newVal })
    }
  }
}
</script>
