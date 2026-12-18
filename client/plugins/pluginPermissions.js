/**
 * Plugin permissions as text, matching describePermissions in server/utils/pluginManifest.js.
 * The server enforces the permissions; this only shows them.
 */

/**
 * @param {Object|null} permissions normalized permissions from the server: { network, events, libraryItems, users, fullAccess, htmlPages }
 * @param {Object[]} configFields fields of the plugin's config, to name the setting a { configField } host comes from
 * @param {{ $strings: Object<string, string>, $getString: (key: string, subs: string[]) => string }} vm
 * @returns {{ icon: string, text: string, isWarning: boolean }[]} one item per permission
 */
export function getPermissionItems(permissions, configFields, vm) {
  if (!permissions) return []
  // Full access includes every other permission
  if (permissions.fullAccess) return [{ icon: 'warning', text: vm.$strings.LabelPluginPermissionFullAccess, isWarning: true }]

  const items = []
  const network = permissions.network || []
  if (network.length) {
    const hosts = network.map((host) => {
      if (typeof host === 'string') return host === '*' ? vm.$strings.LabelPluginPermissionNetworkAny : host
      const field = (configFields || []).find((f) => f.name === host.configField)
      return vm.$getString('LabelPluginPermissionNetworkConfig', [field?.label || host.configField])
    })
    items.push({ icon: 'language', text: vm.$getString('LabelPluginPermissionNetwork', [hosts.join(', ')]), isWarning: network.includes('*') })
  }
  if (permissions.events?.length) items.push({ icon: 'notifications', text: vm.$getString('LabelPluginPermissionEvents', [permissions.events.join(', ')]), isWarning: false })
  if (permissions.libraryItems) items.push({ icon: 'library_books', text: vm.$strings.LabelPluginPermissionLibraryItems, isWarning: false })
  if (permissions.users) items.push({ icon: 'group', text: vm.$strings.LabelPluginPermissionUsers, isWarning: false })
  if (permissions.htmlPages) items.push({ icon: 'web', text: vm.$strings.LabelPluginPermissionHtmlPages, isWarning: false })
  return items
}

/**
 * @param {Object|null} permissions
 * @param {Object[]} configFields
 * @param {{ $strings: Object<string, string>, $getString: (key: string, subs: string[]) => string }} vm
 * @returns {string} a sentence about the permissions, for confirm prompts
 */
export function describePermissions(permissions, configFields, vm) {
  if (!permissions) return vm.$strings.MessagePluginPermissionsNotListed
  if (permissions.fullAccess) return vm.$strings.MessagePluginAsksForFullAccess
  const items = getPermissionItems(permissions, configFields, vm)
  if (!items.length) return vm.$strings.MessagePluginAsksForNothing
  return vm.$getString('MessagePluginAsksFor', [items.map((item) => item.text).join('; ')])
}
