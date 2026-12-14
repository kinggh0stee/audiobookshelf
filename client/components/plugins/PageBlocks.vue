<template>
  <div class="w-full">
    <template v-for="(block, index) in blocks">
      <h2 v-if="block.type === 'heading'" :key="index" class="text-lg font-semibold mt-6 mb-2 break-words" data-block="heading">{{ block.text }}</h2>

      <p v-else-if="block.type === 'text'" :key="index" class="text-sm my-2 whitespace-pre-line break-words" :class="textClass(block.style)" data-block="text">{{ block.text }}</p>

      <div v-else-if="block.type === 'stats'" :key="index" class="flex flex-wrap gap-3 my-3" data-block="stats">
        <div v-for="(item, itemIndex) in block.items" :key="itemIndex" class="bg-primary/50 border border-white/10 rounded-md px-4 py-2 min-w-28 max-w-full">
          <p class="text-2xl font-semibold break-words">{{ item.value }}</p>
          <p class="text-xs text-gray-300 break-words">{{ item.label }}</p>
        </div>
      </div>

      <div v-else-if="block.type === 'table'" :key="index" class="my-3 overflow-x-auto" data-block="table">
        <table class="tracksTable">
          <tr>
            <th v-for="column in block.columns" :key="column.key" class="text-left">{{ column.label }}</th>
            <th v-if="block.rowActions.length" class="w-px">
              <span class="sr-only">{{ $strings.LabelActions }}</span>
            </th>
          </tr>
          <tr v-for="(row, rowIndex) in block.rows" :key="row.id || rowIndex" :data-row="row.id">
            <td v-for="(cell, cellIndex) in row.cells" :key="cellIndex" class="text-sm">
              <!-- Long text wraps in its column instead of squeezing the other columns -->
              <div class="max-w-md break-words whitespace-pre-line">{{ cell }}</div>
            </td>
            <td v-if="block.rowActions.length" class="whitespace-nowrap text-right">
              <ui-btn v-for="action in block.rowActions" :key="action.name" small :color="buttonColor(action.style)" class="ml-1" :disabled="disabled" :loading="isProcessing(action.name, row.id)" @click.stop="clickAction(action, { rowId: row.id })">{{ action.label }}</ui-btn>
            </td>
          </tr>
        </table>
        <p v-if="!block.rows.length" class="text-sm text-gray-400 py-2 px-1">{{ block.emptyText || $strings.MessageNoItems }}</p>
      </div>

      <ul v-else-if="block.type === 'links'" :key="index" class="my-3" data-block="links">
        <li v-for="(link, linkIndex) in block.links" :key="linkIndex" class="py-0.5">
          <a :href="safeUrl(link.url)" target="_blank" rel="noopener noreferrer" class="inline-flex items-center text-sm text-blue-400 hover:underline"><span class="material-symbols text-base mr-1" aria-hidden="true">open_in_new</span>{{ link.label }}</a>
        </li>
      </ul>

      <form v-else-if="block.type === 'form'" :key="index" class="my-3 max-w-2xl" :data-form="block.name" @submit.prevent="submitForm(block)">
        <plugins-form-fields :ref="`form-${block.name}`" v-model="formValues[block.name]" :form-fields="block.formFields" :id-prefix="`plugin-page-${block.name}`" :disabled="disabled" />
        <div class="flex pt-2">
          <div class="grow" />
          <ui-btn type="submit" small color="bg-success" :loading="isProcessing(block.name, null)" :disabled="disabled">{{ block.submitLabel || $strings.ButtonSubmit }}</ui-btn>
        </div>
      </form>

      <div v-else-if="block.type === 'buttons'" :key="index" class="flex flex-wrap gap-2 my-3" data-block="buttons">
        <ui-btn v-for="button in block.buttons" :key="button.name" small :color="buttonColor(button.style)" :disabled="disabled" :loading="isProcessing(button.name, null)" @click.stop="clickAction(button, {})">{{ button.label }}</ui-btn>
      </div>
    </template>
  </div>
</template>

<script>
import { getFormDefaults } from '@/plugins/pluginForms'

const BUTTON_COLORS = { primary: 'bg-primary', success: 'bg-success', error: 'bg-error' }
const TEXT_CLASSES = { normal: 'text-gray-100', muted: 'text-gray-400', success: 'text-success', warning: 'text-warning', error: 'text-error' }

/**
 * Shows the blocks of a plugin page (see normalizePage in server/utils/pluginResults.js) as plain text.
 * Emits action with { action, rowId, values } when a form is sent or a button is clicked,
 * after asking the user when the action has a confirm message.
 */
export default {
  props: {
    /** Checked blocks from GET /api/plugins/:id/pages/:page */
    blocks: {
      type: Array,
      default: () => []
    },
    /** The action that is running, to show it loading */
    processing: {
      type: Object,
      default: null
    },
    disabled: Boolean
  },
  data() {
    return {
      /** Values of each form, keyed by form name */
      formValues: {}
    }
  },
  watch: {
    blocks: {
      immediate: true,
      handler() {
        this.initFormValues()
      }
    }
  },
  methods: {
    initFormValues() {
      const formValues = {}
      for (const block of this.blocks) {
        if (block.type !== 'form') continue
        formValues[block.name] = { ...getFormDefaults(block.formFields), ...(block.values || {}) }
      }
      this.formValues = formValues
    },
    textClass(style) {
      return TEXT_CLASSES[style] || TEXT_CLASSES.normal
    },
    buttonColor(style) {
      return BUTTON_COLORS[style] || BUTTON_COLORS.primary
    },
    safeUrl(url) {
      // The server only sends http(s) links
      return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null
    },
    isProcessing(actionName, rowId) {
      return !!this.processing && this.processing.action === actionName && (this.processing.rowId || null) === (rowId || null)
    },
    submitForm(block) {
      const formFields = this.$refs[`form-${block.name}`]
      const form = Array.isArray(formFields) ? formFields[0] : formFields
      if (form && form.validate().length) return
      this.$emit('action', { action: block.name, rowId: null, values: this.formValues[block.name] })
    },
    clickAction(action, { rowId = null }) {
      const run = () => this.$emit('action', { action: action.name, rowId, values: null })
      if (!action.confirm) return run()
      this.$store.commit('globals/setConfirmPrompt', {
        message: action.confirm,
        type: 'yesNo',
        yesButtonText: action.label,
        callback: (confirmed) => {
          if (confirmed) run()
        }
      })
    }
  }
}
</script>
