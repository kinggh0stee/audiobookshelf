const cron = require('../../libs/nodeCron')
const Logger = require('../../Logger')
const SocketAuthority = require('../../SocketAuthority')
const { PluginError } = require('../../utils/pluginError')
const { isPlainObject, formatDuration } = require('./shared')

/**
 * @typedef {import('../PluginManager').PluginJob} PluginJob
 * @typedef {import('../PluginManager').PluginJobState} PluginJobState
 * @typedef {import('../PluginManager').PluginEntry} PluginEntry
 */

/** Scheduled jobs of plugins. The methods are added to PluginManager. */
class PluginManagerJobs {
  /**
   * Start the cron tasks of the plugin's scheduled jobs. Jobs run in server time.
   *
   * @param {PluginEntry} plugin
   */
  scheduleJobs(plugin) {
    for (const job of plugin.manifest.jobs) {
      const task = cron.schedule(job.schedule, () => {
        if (plugin.runningJobs.has(job.name)) {
          Logger.warn(`[PluginManager] Skipped job "${job.name}" of plugin "${plugin.manifest.name}": it is still running`)
          return
        }
        this.startJob(plugin, job.name, { trigger: 'schedule' }).catch((error) => Logger.error(`[PluginManager] Job "${job.name}" of plugin "${plugin.manifest.name}" failed`, error))
      })
      plugin.jobTasks.push(task)
    }
  }

  /** @param {PluginEntry} plugin */
  stopJobs(plugin) {
    for (const task of plugin.jobTasks.splice(0)) {
      task.stop()
      cron.getTasks().delete(task.options.name)
    }
  }

  /**
   * Run a scheduled job of a running plugin now. Returns once the run has started.
   *
   * @param {PluginEntry} plugin
   * @param {string} jobName
   * @param {Object} options
   * @param {'schedule'|'manual'} options.trigger
   * @param {import('../../models/User')} [options.user] who started a manual run
   * @returns {Promise<PluginJobState>} the finished run
   * @throws {PluginError} synchronously: 404 for an unknown job, 409 when the plugin is not running or the job is running
   */
  startJob(plugin, jobName, { trigger, user = null }) {
    const job = plugin.manifest.jobs.find((j) => j.name === jobName)
    if (!job) throw new PluginError(404, 'Job not found')
    if (plugin.status !== 'running') throw new PluginError(409, 'The plugin is not running')
    if (plugin.runningJobs.has(job.name)) throw new PluginError(409, 'The job is already running')

    /** @type {PluginJobState} */
    const state = { startedAt: Date.now(), finishedAt: null, durationMs: null, trigger, success: null, message: null }
    plugin.runningJobs.set(job.name, state)
    Logger.info(`[PluginManager] Running job "${job.name}" of plugin "${plugin.manifest.name}"${user ? ` for user "${user.username}"` : ''}`)
    this.notifyJobChanged(plugin, job)
    return this.finishJob(plugin, job, state)
  }

  /**
   * @param {PluginEntry} plugin
   * @param {PluginJob} job
   * @param {PluginJobState} state the running state, completed in place
   * @returns {Promise<PluginJobState>}
   */
  async finishJob(plugin, job, state) {
    const runId = plugin.runId
    try {
      const result = await this.callHook(plugin, 'onJob', {}, [job.name], { timeoutMs: this.jobTimeoutMs })
      state.finishedAt = Date.now()
      state.durationMs = state.finishedAt - state.startedAt
      state.success = result.success
      state.message = result.message || (result.timedOut ? `Timed out after ${formatDuration(this.jobTimeoutMs)}` : result.threw ? 'The job threw an error, see the server log' : null)
      if (plugin.runId === runId && plugin.instance) {
        const jobNames = plugin.manifest.jobs.map((j) => j.name)
        const jobState = Object.fromEntries(Object.entries(isPlainObject(plugin.instance.jobState) ? plugin.instance.jobState : {}).filter(([name]) => jobNames.includes(name)))
        plugin.instance.jobState = { ...jobState, [job.name]: state }
        plugin.instance.changed('jobState', true)
        await plugin.instance.save()
      }
    } finally {
      plugin.runningJobs.delete(job.name)
      this.notifyJobChanged(plugin, job)
    }
    Logger.info(`[PluginManager] Job "${job.name}" of plugin "${plugin.manifest.name}" ${state.success ? 'finished' : 'failed'} after ${state.durationMs} ms${state.message ? `: ${state.message}` : ''}`)
    return state
  }

  /**
   * @param {PluginEntry} plugin
   * @param {PluginJob} job
   * @returns {PluginJob & { isRunning: boolean, lastRun: PluginJobState|null, runningSince: number|null }}
   */
  getJobJSON(plugin, job) {
    const running = plugin.runningJobs.get(job.name)
    const lastRun = isPlainObject(plugin.instance?.jobState) ? plugin.instance.jobState[job.name] || null : null
    return { ...job, isRunning: !!running, runningSince: running?.startedAt || null, lastRun }
  }

  /**
   * Tell admins that a job started or finished, so plugin pages can show it
   *
   * @param {PluginEntry} plugin
   * @param {PluginJob} job
   */
  notifyJobChanged(plugin, job) {
    SocketAuthority.adminEmitter('plugin_job_updated', { pluginId: plugin.manifest.id, job: this.getJobJSON(plugin, job) })
  }
}

module.exports = PluginManagerJobs
