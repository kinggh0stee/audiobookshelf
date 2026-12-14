<template>
  <div>
    <div class="flex items-center mb-4">
      <nuxt-link to="/config/plugins" class="hover:underline">
        <h1 class="text-lg">{{ $strings.HeaderPlugins }}</h1>
      </nuxt-link>
      <span class="material-symbols text-2xl px-1">chevron_right</span>
      <h1 class="text-lg">{{ plugin.name }}</h1>
    </div>

    <!-- Keyed: going from one plugin's settings to another's reuses this page, and the forms and logs must start again -->
    <app-settings-content :key="plugin.id" :header-text="plugin.name">
      <template #header-items>
        <p v-if="plugin.version" class="text-sm text-gray-300 ml-2">v{{ plugin.version }}</p>
      </template>

      <p v-if="plugin.owner" class="text-sm text-gray-300 mb-2">{{ $strings.LabelAuthor }}: {{ plugin.owner }}</p>
      <p v-if="description" class="text-gray-200 mb-4 whitespace-pre-line">{{ description }}</p>

      <div v-if="documentationUrl || repositoryUrl" class="flex flex-wrap items-center mb-4 text-sm">
        <a v-if="documentationUrl" :href="documentationUrl" target="_blank" rel="noopener noreferrer" class="flex items-center text-blue-400 hover:underline mr-6"> <span class="material-symbols text-base mr-1">menu_book</span>{{ $strings.LabelDocumentation }} </a>
        <a v-if="repositoryUrl" :href="repositoryUrl" target="_blank" rel="noopener noreferrer" class="flex items-center text-blue-400 hover:underline"> <span class="material-symbols text-base mr-1">code</span>{{ $strings.LabelRepository }} </a>
      </div>

      <p v-if="missing" class="text-sm text-error border border-error/50 rounded-md px-3 py-2 mb-4">{{ $strings.MessagePluginDevMissing }}</p>
      <template v-else-if="plugin.status !== 'running'">
        <p class="text-sm text-warning" :class="plugin.status === 'failed' && plugin.error ? 'mb-1' : 'mb-4'">{{ plugin.hasRecord ? $strings.MessagePluginNotRunning : $strings.MessagePluginEnableToChangeSettings }}</p>
        <p v-if="plugin.status === 'failed' && plugin.error" class="text-sm text-error mb-4 whitespace-pre-line break-words">{{ plugin.error }}</p>
      </template>

      <h2 class="text-base font-semibold mb-1">{{ $strings.HeaderPermissions }}</h2>
      <plugins-permissions class="mb-1" :permissions="plugin.permissions" :config-fields="configFormFields" />
      <p class="text-xs text-gray-400 mb-4">{{ processText }}</p>

      <template v-if="pages.length">
        <h2 class="text-base font-semibold mb-1">{{ $strings.HeaderPluginPages }}</h2>
        <div class="flex flex-wrap gap-2 mb-4">
          <nuxt-link v-for="page in pages" :key="page.name" :to="page.path" class="flex items-center text-sm rounded-md border border-white/20 px-2 py-1 hover:bg-white/5" :class="isPluginRunning ? '' : 'pointer-events-none opacity-50'">
            <span class="material-symbols text-base mr-1" aria-hidden="true">{{ page.icon || 'article' }}</span>
            <span>{{ page.label }}</span>
          </nuxt-link>
        </div>
      </template>

      <div class="w-full h-px bg-white/10 my-4" />

      <plugins-config-form v-if="hasConfigFields" :form-fields="configFormFields" :description="configDescription" :config="plugin.config" :secrets-set="plugin.secretsSet || []" :save-url="`/api/plugins/${encodeURIComponent(plugin.id)}/config`" :id-prefix="`plugin-config-${plugin.id}`" :disabled="!plugin.hasRecord" @saved="configSaved" />
      <p v-else class="text-gray-300">{{ $strings.MessagePluginHasNoConfig }}</p>
      <p v-if="hasUserConfig" class="text-sm text-gray-300 mt-4">{{ $strings.MessagePluginHasUserSettings }}</p>

      <template v-if="jobs.length">
        <div class="w-full h-px bg-white/10 my-4" />
        <h2 class="text-lg mb-1">{{ $strings.HeaderPluginJobs }}</h2>
        <p class="text-sm text-gray-300 mb-2">{{ $strings.MessagePluginJobsDescription }}</p>
        <div v-for="job in jobs" :key="job.name" class="py-2 flex items-start gap-3" :data-job="job.name">
          <div class="grow min-w-0">
            <p class="font-semibold">{{ job.label }}</p>
            <p v-if="job.description" class="text-sm text-gray-300">{{ job.description }}</p>
            <p class="text-xs text-gray-400 pt-1">
              {{ job.scheduleText }}<span v-if="job.nextRunText"> · {{ job.nextRunText }}</span>
            </p>
            <p class="text-xs pt-1" :class="job.statusClass">{{ job.statusText }}</p>
            <p v-if="job.message" class="text-xs text-gray-300 pt-1 whitespace-pre-line break-words">{{ job.message }}</p>
          </div>
          <ui-btn small :loading="job.isRunning || startingJob === job.name" :disabled="!isPluginRunning || job.isRunning" @click.stop="runJob(job)">{{ $strings.ButtonPluginRunJob }}</ui-btn>
        </div>
      </template>

      <template v-if="routes.length">
        <div class="w-full h-px bg-white/10 my-4" />
        <h2 class="text-lg mb-1">{{ $strings.HeaderPluginRoutes }}</h2>
        <p class="text-sm text-gray-300 mb-2">{{ $strings.MessagePluginRoutesDescription }}</p>
        <table class="tracksTable">
          <tr>
            <th class="text-left w-20">{{ $strings.LabelPluginRouteMethod }}</th>
            <th class="text-left">{{ $strings.LabelPath }}</th>
            <th class="text-left w-32">{{ $strings.LabelAccessibleBy }}</th>
          </tr>
          <tr v-for="route in routes" :key="`${route.method} ${route.path}`">
            <td class="font-mono text-sm">{{ route.method }}</td>
            <td class="font-mono text-sm break-all">{{ route.fullPath }}</td>
            <td class="text-sm">{{ route.accessText }}</td>
          </tr>
        </table>
      </template>

      <template v-if="metadataProviders.length">
        <div class="w-full h-px bg-white/10 my-4" />
        <h2 class="text-lg mb-1">{{ $strings.HeaderPluginMetadataProviders }}</h2>
        <p class="text-sm text-gray-300 mb-2">{{ $strings.MessagePluginMetadataProvidersDescription }}</p>
        <ul class="list-disc pl-6">
          <li v-for="provider in metadataProviders" :key="provider.name" class="text-sm py-0.5">{{ provider.label }}</li>
        </ul>
      </template>

      <div class="w-full h-px bg-white/10 my-4" />
      <plugins-log-viewer :plugin-id="plugin.id" />
    </app-settings-content>
  </div>
</template>

<script>
import { getPluginStrings, translate, translateFormFields } from '@/plugins/pluginForms'

export default {
  async asyncData({ store, params, redirect, app }) {
    if (!store.getters['user/getIsAdminOrUp'] || !store.getters['getPluginsEnabled']) {
      return redirect('/config')
    }
    const plugin = await app.$axios.$get(`/api/plugins/${encodeURIComponent(params.id)}`).catch((error) => {
      console.error('Failed to get plugin', error)
      return null
    })
    if (!plugin) {
      return redirect('/config/plugins')
    }
    return {
      plugin
    }
  },
  data() {
    return {
      startingJob: null,
      /** A development plugin that cannot be found right now, e.g. while its manifest has an error */
      missing: false
    }
  },
  watch: {
    'plugin.id'() {
      this.startingJob = null
      this.missing = false
    }
  },
  computed: {
    manifest() {
      return this.plugin.manifest || {}
    },
    strings() {
      return getPluginStrings(this.manifest.localization, this.$languageCodes.current)
    },
    description() {
      return translate(this.strings, this.manifest.descriptionKey, this.plugin.description)
    },
    isPluginRunning() {
      return this.plugin.status === 'running'
    },
    configFormFields() {
      return translateFormFields(this.manifest.config?.formFields, this.strings)
    },
    hasConfigFields() {
      return this.configFormFields.some((field) => field.type !== 'section')
    },
    configDescription() {
      const config = this.manifest.config
      return config ? translate(this.strings, config.descriptionKey, config.description) || null : null
    },
    hasUserConfig() {
      return !!this.manifest.userConfig
    },
    dateFormat() {
      return this.$store.state.serverSettings.dateFormat
    },
    timeFormat() {
      return this.$store.state.serverSettings.timeFormat
    },
    jobs() {
      return (this.plugin.jobs || []).map((job) => ({
        ...job,
        label: translate(this.strings, job.labelKey, job.label),
        description: translate(this.strings, job.descriptionKey, job.description),
        scheduleText: this.$parseCronExpression(job.schedule, this)?.description || job.schedule,
        nextRunText: this.getNextRunText(job),
        ...this.getJobStatus(job)
      }))
    },
    routes() {
      const accessText = {
        user: this.$strings.LabelPluginRouteAccessUser,
        admin: this.$strings.LabelPluginRouteAccessAdmin,
        root: this.$strings.LabelPluginRouteAccessRoot
      }
      return (this.manifest.routes || []).map((route) => ({
        ...route,
        fullPath: `${this.$config.routerBasePath}/api/plugins/${this.plugin.id}/routes${route.path}`,
        accessText: accessText[route.access] || route.access
      }))
    },
    metadataProviders() {
      return this.manifest.metadataProviders || []
    },
    processText() {
      if (!this.plugin.runsInOwnProcess) return this.$strings.LabelPluginRunsInServer
      return this.plugin.pid ? this.$getString('LabelPluginRunsInOwnProcessPid', [String(this.plugin.pid)]) : this.$strings.LabelPluginRunsInOwnProcess
    },
    pages() {
      const isRoot = this.$store.getters['user/getIsRoot']
      // Only admins open this page, so "user" and "admin" pages are for them
      return (this.manifest.pages || [])
        .filter((page) => page.access !== 'root' || isRoot)
        .map((page) => ({
          ...page,
          label: translate(this.strings, page.labelKey, page.label),
          path: `/plugins/${encodeURIComponent(this.plugin.id)}/${encodeURIComponent(page.name)}`
        }))
    },
    documentationUrl() {
      return this.safeUrl(this.plugin.documentationUrl)
    },
    repositoryUrl() {
      return this.safeUrl(this.plugin.repositoryUrl)
    }
  },
  methods: {
    safeUrl(url) {
      return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null
    },
    formatTime(ms) {
      return this.$formatDatetime(ms, this.dateFormat, this.timeFormat)
    },
    getNextRunText(job) {
      // Jobs are only scheduled while the plugin runs
      if (!this.isPluginRunning) return null
      try {
        return `${this.$strings.LabelNextScheduledRun}: ${this.$formatJsDatetime(this.$getNextScheduledDate(job.schedule), this.dateFormat, this.timeFormat)}`
      } catch (error) {
        console.error('Failed to get the next run of job', job.name, error)
        return null
      }
    },
    getJobStatus(job) {
      if (job.isRunning) {
        return { statusText: this.$getString('LabelPluginJobRunning', [this.formatTime(job.runningSince)]), statusClass: 'text-gray-200', message: null }
      }
      const lastRun = job.lastRun
      if (!lastRun?.finishedAt) {
        return { statusText: this.$strings.LabelPluginJobNotRun, statusClass: 'text-gray-400', message: null }
      }
      const duration = this.$elapsedPrettyLocalized((lastRun.durationMs || 0) / 1000, false, true)
      if (lastRun.success) {
        return { statusText: this.$getString('LabelPluginJobSucceeded', [this.formatTime(lastRun.finishedAt), duration]), statusClass: 'text-success', message: lastRun.message || null }
      }
      return { statusText: this.$getString('LabelPluginJobFailed', [this.formatTime(lastRun.finishedAt), duration]), statusClass: 'text-error', message: lastRun.message || null }
    },
    configSaved(data) {
      if (data?.plugin) this.plugin = data.plugin
    },
    setJob(job) {
      if (!job) return
      const jobs = (this.plugin.jobs || []).map((existing) => (existing.name === job.name ? job : existing))
      this.plugin = { ...this.plugin, jobs }
    },
    async runJob(job) {
      if (this.startingJob) return
      this.startingJob = job.name
      try {
        const data = await this.$axios.$post(`/api/plugins/${encodeURIComponent(this.plugin.id)}/jobs/${encodeURIComponent(job.name)}/run`)
        this.setJob(data?.job)
        this.$toast.success(this.$strings.ToastPluginJobStarted)
      } catch (error) {
        console.error('Failed to run plugin job', error)
        const message = typeof error.response?.data === 'string' && error.response.data ? error.response.data : this.$strings.ToastPluginJobFailedToStart
        this.$toast.error(message)
      } finally {
        this.startingJob = null
      }
    },
    jobUpdated(data) {
      if (data?.pluginId !== this.plugin.id) return
      this.setJob(data.job)
    },
    async pluginsUpdated() {
      // Keep the status current. Unsaved changes in the form stay.
      let notFound = false
      const plugin = await this.$axios.$get(`/api/plugins/${encodeURIComponent(this.plugin.id)}`).catch((error) => {
        console.error('Failed to get plugin', error)
        notFound = error.response?.status === 404
        return null
      })
      if (plugin) {
        this.plugin = plugin
        this.missing = false
      } else if (notFound && this.plugin.isDev) {
        // Development plugins come back when their files are fixed. The page and its logs stay open meanwhile.
        this.missing = true
      } else if (notFound) {
        this.$router.replace('/config/plugins')
      }
    }
  },
  mounted() {
    this.$eventBus.$on('plugins-updated', this.pluginsUpdated)
    this.$root.socket?.on('plugin_job_updated', this.jobUpdated)
  },
  beforeDestroy() {
    this.$eventBus.$off('plugins-updated', this.pluginsUpdated)
    this.$root.socket?.off('plugin_job_updated', this.jobUpdated)
  }
}
</script>
