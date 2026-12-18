<template>
  <div>
    <app-settings-content :header-text="$strings.HeaderPlugins" :description="$strings.MessagePluginsDescription">
      <template #header-items>
        <div class="grow" />
        <ui-btn v-if="isRoot" small :loading="reloadingAll" :disabled="isBusy" @click.stop="reloadAllClick">{{ $strings.ButtonReloadAll }}</ui-btn>
      </template>

      <p v-if="!isRoot" class="text-sm text-gray-300 mb-4">{{ $strings.MessagePluginsRootOnly }}</p>

      <div class="flex mb-4">
        <ui-toggle-btns v-model="tab" :items="tabItems" />
      </div>

      <!-- Installed plugins -->
      <div v-if="tab === 'installed'">
        <p v-if="pluginsPath" class="text-sm text-gray-300 mb-1 break-all">{{ $getString('MessagePluginsDirectory', [pluginsPath]) }}</p>
        <p v-if="devPluginsPath" class="text-sm text-gray-300 mb-1 break-all">
          {{ $getString('MessagePluginsDevDirectory', [devPluginsPath]) }}
          <span v-if="devPluginsWatched">{{ $strings.MessagePluginsDevReload }}</span>
        </p>
        <p class="text-sm text-gray-300 mb-1">{{ $strings.MessagePluginPermissionsHelp }}</p>
        <p v-if="hasPermissionModel === false" class="text-sm text-warning border border-warning/50 rounded-md px-3 py-2 my-4">{{ $strings.MessagePluginsNoPermissionModel }}</p>
        <p v-if="loadError" class="text-sm text-error border border-error/50 rounded-md px-3 py-2 my-4 break-words">{{ loadError }}</p>

        <div v-if="loading && !plugins.length" class="flex justify-center py-8">
          <ui-loading-indicator />
        </div>
        <p v-else-if="!plugins.length && !loadError" class="text-center text-gray-300 py-8">{{ $strings.MessageNoPlugins }}</p>
        <div v-else class="mt-4">
          <plugins-installed-row v-for="plugin in plugins" :key="plugin.path" :plugin="plugin" :update="getUpdate(plugin)" :trusted-keys="trustedKeys" :can-manage="isRoot" :processing="processingAction(plugin.path)" :disabled="isBusy" @update="updateClick" @enable="enableClick" @reload="reloadClick" @disable="disableClick" @uninstall="uninstallClick" />
        </div>
        <plugins-manual-install v-if="isRoot && !loadError" :disabled="isBusy && !stagingPlugin" @loading="stagingPlugin = $event" @staged="stagedClick" />
      </div>

      <!-- Plugins in the repositories -->
      <div v-else-if="tab === 'available'">
        <div class="flex flex-wrap items-center gap-2 mb-4">
          <div class="w-full max-w-xs">
            <ui-text-input v-model="search" :placeholder="$strings.PlaceholderSearch" clearable />
          </div>
          <div class="grow" />
          <ui-btn small :loading="loadingCatalog" :disabled="isBusy" @click="loadCatalog(true)">{{ $strings.ButtonRefresh }}</ui-btn>
        </div>
        <p v-for="repository in failedRepositories" :key="repository.id" class="text-sm text-error mb-2 break-words">{{ $getString('MessagePluginRepositoryLoadFailed', [repository.name, repository.error]) }}</p>

        <div v-if="!catalog" class="flex justify-center py-8">
          <ui-loading-indicator />
        </div>
        <div v-else-if="!repositories.length" class="text-center text-gray-300 py-8">
          <p class="mb-4">{{ $strings.MessageNoPluginRepositories }}</p>
          <ui-btn small @click="tab = 'repositories'">{{ $strings.ButtonAddPluginRepository }}</ui-btn>
        </div>
        <p v-else-if="!filteredCatalogPlugins.length" class="text-center text-gray-300 py-8">{{ $strings.MessageNoPluginsFound }}</p>
        <div v-else>
          <plugins-catalog-row v-for="plugin in filteredCatalogPlugins" :key="`${plugin.repositoryId}/${plugin.id}`" :plugin="plugin" :repository-name="getRepositoryName(plugin.repositoryId)" :trusted-keys="trustedKeys" :can-manage="isRoot" :processing="processingAction(catalogKey(plugin)) === 'install'" :disabled="isBusy" @install="installClick" />
        </div>
      </div>

      <!-- Signatures -->
      <div v-else-if="tab === 'signing'">
        <div v-if="!signing" class="flex justify-center py-8">
          <ui-loading-indicator />
        </div>
        <plugins-signing-settings v-else :settings="signing" :can-manage="isRoot" :disabled="isBusy" @updated="signingUpdated" />
      </div>

      <!-- Plugin repositories -->
      <div v-else>
        <p class="text-sm text-gray-200 mb-4">{{ $strings.MessagePluginRepositoriesDescription }}</p>
        <form v-if="isRoot" class="flex items-end mb-6" @submit.prevent="addRepository">
          <div class="grow max-w-2xl">
            <ui-text-input-with-label v-model="newRepositoryUrl" :label="$strings.LabelPluginRepositoryUrl" placeholder="https://example.com/plugins.json" :disabled="addingRepository" />
          </div>
          <ui-btn type="submit" class="ml-2" :loading="addingRepository" :disabled="isBusy || !newRepositoryUrl.trim()">{{ $strings.ButtonAdd }}</ui-btn>
        </form>

        <div v-if="!catalog" class="flex justify-center py-8">
          <ui-loading-indicator />
        </div>
        <p v-else-if="!repositories.length" class="text-center text-gray-300 py-8">{{ $strings.MessageNoPluginRepositories }}</p>
        <div v-else>
          <div v-for="repository in repositories" :key="repository.id" class="flex items-start px-3 py-3 border-b border-white/10">
            <span class="material-symbols text-2xl mr-3 mt-0.5" :class="repository.error ? 'text-error' : 'text-gray-300'">inventory_2</span>
            <div class="grow min-w-0">
              <div class="flex items-center flex-wrap gap-x-2 gap-y-1">
                <p class="text-base font-semibold">{{ repository.name }}</p>
                <p v-if="!repository.error" class="text-sm text-gray-300">{{ $getString('LabelPluginRepositoryPluginCount', [repository.pluginCount]) }}</p>
              </div>
              <p v-if="repository.description" class="text-sm text-gray-200 pt-1">{{ repository.description }}</p>
              <p class="text-xs text-gray-400 pt-1 font-mono break-all">{{ repository.url }}</p>
              <p v-if="repository.isInsecure" class="text-sm text-warning pt-1">{{ $strings.MessagePluginRepositoryInsecure }}</p>
              <p v-if="repository.error" class="text-sm text-error pt-1 break-words">{{ repository.error }}</p>
              <div v-if="repository.warnings.length" class="text-xs text-gray-300 pt-1">
                <p>{{ $strings.MessagePluginRepositoryWarnings }}</p>
                <ul class="list-disc pl-5">
                  <li v-for="(warning, index) in repository.warnings.slice(0, 5)" :key="index" class="break-words">{{ warning }}</li>
                </ul>
                <p v-if="repository.warnings.length > 5" class="pl-5">{{ $getString('LabelPluginRepositoryMoreWarnings', [repository.warnings.length - 5]) }}</p>
              </div>
            </div>
            <ui-btn v-if="isRoot" small color="bg-error" class="ml-2 shrink-0" :loading="processingAction(repositoryKey(repository)) === 'remove'" :disabled="isBusy" @click.stop="removeRepositoryClick(repository)">{{ $strings.ButtonRemove }}</ui-btn>
          </div>
        </div>
      </div>
    </app-settings-content>
  </div>
</template>

<script>
import { describePermissions } from '@/plugins/pluginPermissions'
import { describeSignature, describeSigningKey } from '@/plugins/pluginSigning'

const TABS = ['installed', 'available', 'repositories', 'signing']

export default {
  asyncData({ store, redirect }) {
    if (!store.getters['user/getIsAdminOrUp'] || !store.getters['getPluginsEnabled']) {
      redirect('/config')
    }
  },
  data() {
    return {
      tab: TABS.includes(this.$route.query.tab) ? this.$route.query.tab : 'installed',
      loading: false,
      pluginsPath: null,
      devPluginsPath: null,
      devPluginsWatched: false,
      loadError: null,
      /** null until loaded */
      hasPermissionModel: null,
      plugins: [],
      loadingCatalog: false,
      catalog: null,
      /** Signing settings, null until loaded */
      signing: null,
      search: '',
      newRepositoryUrl: '',
      addingRepository: false,
      reloadingAll: false,
      /** A plugin zip is being uploaded or downloaded */
      stagingPlugin: false,
      /** @type {{ key: string, action: string }|null} */
      processing: null,
      refreshTimeout: null
    }
  },
  watch: {
    tab(tab) {
      if (this.$route.query.tab !== tab) this.$router.replace({ query: { ...this.$route.query, tab } })
    },
    '$route.query.tab'(tab) {
      // Back and forward in the browser, and links to a tab
      if (TABS.includes(tab) && tab !== this.tab) this.tab = tab
    }
  },
  computed: {
    isRoot() {
      return this.$store.getters['user/getIsRoot']
    },
    isBusy() {
      return !!this.processing || this.reloadingAll || this.addingRepository || this.stagingPlugin
    },
    tabItems() {
      return [
        { value: 'installed', text: `${this.$strings.LabelPluginsInstalled} (${this.plugins.length})` },
        { value: 'available', text: this.$strings.LabelPluginsAvailable },
        { value: 'repositories', text: this.$strings.LabelPluginRepositories },
        { value: 'signing', text: this.$strings.LabelPluginSigning }
      ]
    },
    trustedKeys() {
      return this.signing?.trustedKeys || []
    },
    repositories() {
      return this.catalog?.repositories || []
    },
    failedRepositories() {
      return this.repositories.filter((repository) => repository.error)
    },
    filteredCatalogPlugins() {
      const plugins = this.catalog?.plugins || []
      const search = this.search.trim().toLowerCase()
      if (!search) return plugins
      return plugins.filter((plugin) => [plugin.name, plugin.description, plugin.owner].some((text) => text && text.toLowerCase().includes(search)))
    }
  },
  methods: {
    catalogKey(catalogPlugin) {
      return `catalog:${catalogPlugin.repositoryId}/${catalogPlugin.id}`
    },
    repositoryKey(repository) {
      return `repository:${repository.id}`
    },
    processingAction(key) {
      return this.processing?.key === key ? this.processing.action : null
    },
    getRepositoryName(repositoryId) {
      return this.repositories.find((repository) => repository.id === repositoryId)?.name || null
    },
    /**
     * @returns {Object|null} the catalog plugin with a newer version of an installed plugin
     */
    getUpdate(plugin) {
      if (!plugin.id || !this.catalog) return null
      return this.catalog.plugins.find((catalogPlugin) => catalogPlugin.id === plugin.id && catalogPlugin.updateAvailable) || null
    },
    getErrorMessage(error, fallback) {
      const data = error.response?.data
      return typeof data === 'string' && data ? data : fallback
    },
    confirm(options) {
      return new Promise((resolve) => {
        this.$store.commit('globals/setConfirmPrompt', {
          type: 'yesNo',
          ...options,
          callback: (confirmed, checkboxValue) => resolve(confirmed ? { checkboxValue } : null)
        })
      })
    },
    async loadPlugins() {
      this.loading = true
      try {
        const data = await this.$axios.$get('/api/plugins')
        this.pluginsPath = data.pluginsPath
        this.devPluginsPath = data.devPluginsPath || null
        this.devPluginsWatched = !!data.devPluginsWatched
        this.loadError = data.loadError || null
        this.hasPermissionModel = data.hasPermissionModel !== false
        this.plugins = data.plugins || []
      } catch (error) {
        console.error('Failed to load plugins', error)
        this.$toast.error(this.$strings.ToastFailedToLoadData)
      } finally {
        this.loading = false
      }
    },
    /**
     * Plugins in all repositories. The server caches repository indexes for a few minutes.
     *
     * @param {boolean} [refresh] download all repository indexes again
     */
    async loadCatalog(refresh = false) {
      if (this.loadingCatalog) return
      this.loadingCatalog = true
      try {
        this.catalog = await this.$axios.$get(`/api/plugins/catalog${refresh ? '?refresh=1' : ''}`)
      } catch (error) {
        console.error('Failed to load plugin catalog', error)
        this.$toast.error(this.getErrorMessage(error, this.$strings.ToastFailedToLoadData))
        if (!this.catalog) this.catalog = { repositories: [], plugins: [] }
      } finally {
        this.loadingCatalog = false
      }
    },
    async loadSigning() {
      try {
        this.signing = await this.$axios.$get('/api/plugins/signing')
      } catch (error) {
        console.error('Failed to load plugin signing settings', error)
        if (!this.signing) this.signing = { requireSignatures: false, trustedKeys: [] }
      }
    },
    signingUpdated(signing) {
      this.signing = signing
    },
    /**
     * @param {Object|null} signature
     * @returns {string} the signature as a sentence for confirm prompts, or an empty string
     */
    signatureSentence(signature) {
      const info = describeSignature(signature, this.trustedKeys, this)
      return info ? ` ${info.text}.` : ''
    },
    refresh() {
      return Promise.all([this.loadPlugins(), this.loadCatalog(), this.loadSigning()])
    },
    /**
     * Run a change and load the plugins again
     *
     * @param {string} key
     * @param {string} action
     * @param {() => Promise<any>} request
     */
    async runChange(key, action, request) {
      if (this.isBusy) return
      this.processing = { key, action }
      try {
        await request()
      } catch (error) {
        console.error(`Failed to ${action}`, error)
        this.$toast.error(this.getErrorMessage(error, this.$strings.ToastFailedToUpdate))
      } finally {
        await this.refresh()
        this.processing = null
      }
    },
    /**
     * Toast the result of a change that starts a plugin
     *
     * @param {Object} plugin from the server
     * @param {string} successMessage
     */
    toastPluginStarted(plugin, successMessage) {
      if (plugin.status === 'failed') this.$toast.error(plugin.error || this.$strings.ToastFailedToUpdate)
      else this.$toast.success(successMessage)
    },
    async enableClick(plugin) {
      if (plugin.status === 'awaitingApproval') {
        const message = this.$getString(plugin.wasApproved ? 'MessageConfirmEnableChangedPlugin' : 'MessageConfirmEnablePlugin', [plugin.name])
        const confirmed = await this.confirm({
          message: `${message} ${describePermissions(plugin.permissions, plugin.manifest?.config?.formFields, this)}${this.signatureSentence(plugin.signature)}`,
          yesButtonText: this.$strings.ButtonApproveAndEnable
        })
        if (!confirmed) return
      }
      await this.runChange(plugin.path, 'enable', async () => {
        // The hash makes sure the server enables the files that were shown here
        const data = await this.$axios.$post(`/api/plugins/${encodeURIComponent(plugin.id)}/enable`, { hash: plugin.hash })
        this.toastPluginStarted(data.plugin, this.$strings.ToastPluginEnabled)
      })
    },
    async reloadClick(plugin) {
      await this.runChange(plugin.path, 'reload', async () => {
        const data = await this.$axios.$post(`/api/plugins/${encodeURIComponent(plugin.id)}/reload`)
        if (data.plugin.status === 'awaitingApproval') this.$toast.warning(this.$strings.MessagePluginFilesChanged)
        else this.toastPluginStarted(data.plugin, this.$strings.ToastPluginReloaded)
      })
    },
    async disableClick(plugin) {
      await this.runChange(plugin.path, 'disable', async () => {
        await this.$axios.$post(`/api/plugins/${encodeURIComponent(plugin.id)}/disable`)
        this.$toast.success(this.$strings.ToastPluginDisabled)
      })
    },
    async uninstallClick(plugin) {
      const confirmed = await this.confirm({
        message: this.$getString('MessageConfirmUninstallPlugin', [plugin.name]),
        checkboxLabel: this.$strings.LabelPluginDeleteData,
        yesButtonText: this.$strings.ButtonUninstall,
        yesButtonColor: 'error'
      })
      if (!confirmed) return
      await this.runChange(plugin.path, 'uninstall', async () => {
        await this.$axios.$delete(`/api/plugins/${encodeURIComponent(plugin.id)}?deleteData=${confirmed.checkboxValue ? 1 : 0}`)
        this.$toast.success(this.$strings.ToastPluginUninstalled)
      })
    },
    updateClick(plugin) {
      const update = this.getUpdate(plugin)
      if (update) this.installRelease(update, update.latestVersion, plugin.path, this.$strings.ButtonUpdate)
    },
    installClick(catalogPlugin, version, buttonText) {
      this.installRelease(catalogPlugin, version, this.catalogKey(catalogPlugin), buttonText)
    },
    /**
     * Install, update or reinstall a plugin from a repository
     *
     * @param {Object} catalogPlugin
     * @param {string} version
     * @param {string} key row that shows the progress
     * @param {string} buttonText Install, Update or Reinstall
     */
    async installRelease(catalogPlugin, version, key, buttonText) {
      const installed = catalogPlugin.installed
      // The permissions shown here are approved with the install. A plugin that needs more waits for approval.
      const permissions = catalogPlugin.releases.find((release) => release.version === version)?.permissions || null
      const message = installed ? this.$getString('MessageConfirmUpdatePlugin', [catalogPlugin.name, installed.version, version]) : this.$getString('MessageConfirmInstallPlugin', [catalogPlugin.name, version, this.getRepositoryName(catalogPlugin.repositoryId)])
      // The server refuses releases that are not signed with the key the repository lists
      const signingKey = catalogPlugin.signingKey ? ` ${describeSigningKey(catalogPlugin.signingKey, this.trustedKeys, this)}.` : ''
      const confirmed = await this.confirm({
        message: `${message} ${describePermissions(permissions, [], this)}${signingKey}`,
        yesButtonText: buttonText
      })
      if (!confirmed) return
      await this.runChange(key, key.startsWith('catalog:') ? 'install' : 'update', async () => {
        const data = await this.$axios.$post('/api/plugins/install', { repositoryId: catalogPlugin.repositoryId, pluginId: catalogPlugin.id, version, permissions })
        if (data.message) this.$toast.warning(data.message)
        else this.$toast.success(installed ? this.$strings.ToastPluginUpdated : this.$strings.ToastPluginInstalled)
      })
    },
    /**
     * Ask the root user to install a plugin from a zip file or a link, after the server checked it
     *
     * @param {Object} staged from POST /api/plugins/install/url or /upload
     */
    async stagedClick(staged) {
      const stagedPath = `/api/plugins/install/staged/${encodeURIComponent(staged.id)}`
      if (staged.signatureRefusal) {
        // The server would refuse to install it, e.g. the installed version was signed and this one is not
        this.$toast.error(staged.signatureRefusal)
        this.$axios.$delete(stagedPath).catch(() => {})
        return
      }
      const installed = staged.installed
      let message = ''
      if (installed) message = this.$getString('MessageConfirmUpdatePlugin', [staged.name, installed.version, staged.version])
      else if (staged.origin.type === 'url') message = this.$getString('MessageConfirmInstallPluginFromUrl', [staged.name, staged.version, staged.origin.url])
      else message = this.$getString('MessageConfirmInstallPluginFromFile', [staged.name, staged.version, staged.origin.filename])
      if (staged.isInsecure) message += ` ${this.$strings.MessagePluginDownloadInsecure}`
      const confirmed = await this.confirm({
        message: `${message} ${describePermissions(staged.permissions, staged.configFormFields, this)}${this.signatureSentence(staged.signature)}`,
        yesButtonText: installed ? this.$strings.ButtonUpdate : this.$strings.ButtonInstall
      })
      if (!confirmed) {
        // The server removes it after a while anyway
        this.$axios.$delete(stagedPath).catch(() => {})
        return
      }
      // The permissions shown here are approved with the install. A plugin that needs more waits for approval.
      await this.runChange(`staged:${staged.id}`, 'install', async () => {
        const data = await this.$axios.$post(stagedPath, { permissions: staged.permissions })
        if (data.message) this.$toast.warning(data.message)
        else if (data.plugin.status === 'failed') this.$toast.error(data.plugin.error || this.$strings.ToastFailedToUpdate)
        else this.$toast.success(installed ? this.$strings.ToastPluginUpdated : this.$strings.ToastPluginInstalled)
      })
    },
    async reloadAllClick() {
      const confirmed = await this.confirm({
        message: this.$strings.MessageConfirmReloadAllPlugins,
        yesButtonText: this.$strings.ButtonReloadAll
      })
      if (!confirmed || this.isBusy) return
      this.reloadingAll = true
      try {
        await this.$axios.$post('/api/plugins/reload')
        this.$toast.success(this.$strings.ToastPluginsReloaded)
      } catch (error) {
        console.error('Failed to reload plugins', error)
        this.$toast.error(this.getErrorMessage(error, this.$strings.ToastFailedToUpdate))
      } finally {
        await this.refresh()
        this.reloadingAll = false
      }
    },
    async addRepository() {
      const url = this.newRepositoryUrl.trim()
      if (!url || this.isBusy) return
      this.addingRepository = true
      try {
        await this.$axios.$post('/api/plugins/repositories', { url })
        this.newRepositoryUrl = ''
        this.$toast.success(this.$strings.ToastPluginRepositoryAdded)
        await this.loadCatalog()
      } catch (error) {
        console.error('Failed to add plugin repository', error)
        this.$toast.error(this.getErrorMessage(error, this.$strings.ToastFailedToUpdate))
      } finally {
        this.addingRepository = false
      }
    },
    async removeRepositoryClick(repository) {
      const confirmed = await this.confirm({
        message: this.$getString('MessageConfirmRemovePluginRepository', [repository.name]),
        yesButtonText: this.$strings.ButtonRemove,
        yesButtonColor: 'error'
      })
      if (!confirmed) return
      await this.runChange(this.repositoryKey(repository), 'remove', async () => {
        await this.$axios.$delete(`/api/plugins/repositories/${encodeURIComponent(repository.id)}`)
        this.$toast.success(this.$strings.ToastPluginRepositoryRemoved)
      })
    },
    pluginsUpdated() {
      // Plugins were changed here or by another root user session: load them again once things settle
      clearTimeout(this.refreshTimeout)
      this.refreshTimeout = setTimeout(() => {
        if (!this.isBusy) this.refresh()
      }, 500)
    }
  },
  mounted() {
    this.refresh()
    this.$eventBus.$on('plugins-updated', this.pluginsUpdated)
  },
  beforeDestroy() {
    clearTimeout(this.refreshTimeout)
    this.$eventBus.$off('plugins-updated', this.pluginsUpdated)
  }
}
</script>
