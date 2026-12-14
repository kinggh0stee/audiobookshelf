<template>
  <div class="text-xs">
    <p v-if="!permissions" class="text-gray-400">{{ $strings.LabelPluginPermissionsNotListed }}</p>
    <ul v-else :aria-label="$strings.HeaderPermissions">
      <li v-for="(item, index) in items" :key="index" class="flex items-start py-px" :class="item.isWarning ? 'text-warning' : 'text-gray-300'" :data-permission="item.icon">
        <span class="material-symbols text-sm leading-4 mr-1" aria-hidden="true">{{ item.icon }}</span>
        <span class="min-w-0 break-words">{{ item.text }}</span>
      </li>
      <li v-if="!items.length" class="flex items-start py-px text-gray-400" data-permission="none">
        <span class="material-symbols text-sm leading-4 mr-1" aria-hidden="true">verified_user</span>
        <span>{{ $strings.LabelPluginPermissionsNone }}</span>
      </li>
    </ul>
  </div>
</template>

<script>
import { getPermissionItems } from '@/plugins/pluginPermissions'

/**
 * What a plugin asks to do: one line per permission, full access as a warning
 */
export default {
  props: {
    /** { network, events, libraryItems, users, fullAccess }, or null when the repository does not list them */
    permissions: {
      type: Object,
      default: null
    },
    /** The plugin's config fields, to name the setting a host comes from */
    configFields: {
      type: Array,
      default: () => []
    }
  },
  computed: {
    items() {
      return getPermissionItems(this.permissions, this.configFields, this)
    }
  }
}
</script>
