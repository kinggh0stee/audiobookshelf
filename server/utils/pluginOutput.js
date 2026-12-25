const { StringDecoder } = require('string_decoder')

/**
 * What a plugin process prints and logs goes to the server log, which is in the server's memory and on its disk.
 * These limits keep a plugin that never stops writing from filling either.
 */

/** Longer lines are cut */
const MAX_LINE_LENGTH = 10000
/** What each plugin can log in LOG_WINDOW_MS. The rest is left out, and counted. */
const LOG_WINDOW_MS = 60 * 1000
const LOG_MAX_LINES = 1000
const LOG_MAX_CHARACTERS = 500 * 1000

/**
 * Split a stream into lines without keeping more than MAX_LINE_LENGTH characters of a line in memory
 *
 * @param {import('stream').Readable} stream
 * @param {(line: string) => void} onLine called for each line that is not empty
 */
function readLines(stream, onLine) {
  const decoder = new StringDecoder('utf8')
  let line = ''
  const endLine = () => {
    const text = line
    line = ''
    if (text.trim()) onLine(text)
  }
  const read = (text) => {
    const parts = text.split(/[\r\n]/)
    parts.forEach((part, index) => {
      if (index > 0) endLine()
      if (line.length < MAX_LINE_LENGTH) line += part.slice(0, MAX_LINE_LENGTH - line.length)
    })
  }
  stream.on('data', (chunk) => read(decoder.write(chunk)))
  stream.on('end', () => {
    read(decoder.end())
    endLine()
  })
}

/** Counts what a plugin logs, and leaves out what is over the limit */
class LogLimiter {
  /**
   * @param {(level: string, message: string, source?: 'server') => void} log
   * @param {Object} [limits]
   * @param {number} [limits.windowMs]
   * @param {number} [limits.maxLines]
   * @param {number} [limits.maxCharacters]
   */
  constructor(log, { windowMs = LOG_WINDOW_MS, maxLines = LOG_MAX_LINES, maxCharacters = LOG_MAX_CHARACTERS } = {}) {
    this.log = log
    this.windowMs = windowMs
    this.maxLines = maxLines
    this.maxCharacters = maxCharacters
    this.lines = 0
    this.characters = 0
    this.skipped = 0
    /** @type {NodeJS.Timeout|null} ends the window. null when nothing was logged since the last one. */
    this.timer = null
  }

  /**
   * @param {string} level
   * @param {string} message
   * @param {'server'} [source]
   */
  write(level, message, source) {
    if (!this.timer) {
      this.timer = setTimeout(() => this.endWindow(), this.windowMs)
      this.timer.unref()
    }
    const text = message.slice(0, MAX_LINE_LENGTH)
    if (this.skipped || this.lines >= this.maxLines || this.characters + text.length > this.maxCharacters) {
      if (!this.skipped) this.log('warn', 'it is logging too much, so the rest is left out for now', 'server')
      this.skipped++
      return
    }
    this.lines++
    this.characters += text.length
    this.log(level, text, source)
  }

  /** Start counting again, and say how much was left out */
  endWindow() {
    clearTimeout(this.timer)
    this.timer = null
    if (this.skipped) this.log('warn', `${this.skipped} log line(s) were left out because it logged too much`, 'server')
    this.lines = 0
    this.characters = 0
    this.skipped = 0
  }
}

module.exports = { readLines, LogLimiter, MAX_LINE_LENGTH }
