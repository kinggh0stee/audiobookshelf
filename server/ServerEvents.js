const { EventEmitter } = require('events')
const Logger = require('./Logger')

/**
 * Events about things that happen on the server, for plugins to subscribe to
 * with `context.events.on(name, handler)`.
 *
 * Core code emits them with `ServerEvents.emit(name, () => payload)`. The payload
 * function only runs when something is subscribed, so emitting costs nothing
 * when no plugin listens. Payloads are plain JSON.
 *
 * @see docs/plugins/README.md for the payload of each event
 */
const EVENT_NAMES = Object.freeze(['libraryItem.added', 'libraryItem.updated', 'libraryItem.removed', 'podcastEpisode.downloaded', 'library.scanFinished', 'mediaProgress.updated', 'mediaProgress.finished', 'playbackSession.started', 'playbackSession.closed', 'user.login'])

class ServerEvents {
  constructor() {
    this.emitter = new EventEmitter()
    this.emitter.setMaxListeners(0)
  }

  /** @returns {readonly string[]} */
  get eventNames() {
    return EVENT_NAMES
  }

  /**
   * @param {string} name
   * @returns {boolean}
   */
  isKnownEvent(name) {
    return EVENT_NAMES.includes(name)
  }

  /**
   * @param {string} name
   * @returns {boolean}
   */
  hasListeners(name) {
    return this.emitter.listenerCount(name) > 0
  }

  /**
   * Emit an event. Never throws, so core code can call it anywhere.
   *
   * @param {string} name
   * @param {() => Object} getPayload builds the payload, only called when something is subscribed
   */
  emit(name, getPayload) {
    if (!this.hasListeners(name)) return
    try {
      this.emitter.emit(name, getPayload())
    } catch (error) {
      Logger.error(`[ServerEvents] Failed to emit "${name}"`, error)
    }
  }

  /**
   * @param {string} name
   * @param {(payload: Object) => void} listener must not throw
   * @returns {() => void} unsubscribe
   */
  on(name, listener) {
    this.emitter.on(name, listener)
    return () => this.emitter.off(name, listener)
  }
}
module.exports = new ServerEvents()
