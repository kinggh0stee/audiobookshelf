const Logger = require('../Logger')
const Database = require('../Database')
const { PluginError } = require('../utils/pluginError')
const { normalizePublicKey, getKeyId } = require('../utils/pluginSignature')

/** Key of the settings row with the plugin signing settings */
const SETTINGS_KEY = 'plugin-signing'
const MAX_TRUSTED_KEYS = 100
const KEY_NAME_MAX_LENGTH = 100

/**
 * @typedef TrustedKey A publisher key the root user trusts
 * @property {string} publicKey base64 Ed25519 public key
 * @property {string} name who the key belongs to, as the root user entered it
 * @property {number} addedAt
 *
 * @typedef SigningSettings
 * @property {boolean} requireSignatures plugins must be signed with a trusted key, or the key of their installed version, to be installed or approved
 * @property {TrustedKey[]} trustedKeys
 */

/**
 * @param {string} keyId from getKeyId
 * @returns {string} the key id without spaces, as used in URLs
 */
const compactKeyId = (keyId) => keyId.replace(/ /g, '')

class PluginSigningManager {
  constructor() {
    /** Changes to the settings happen one at a time */
    this.writeQueue = Promise.resolve()
  }

  /** @returns {Promise<SigningSettings>} */
  async getSettings() {
    const setting = await Database.models.setting.findByPk(SETTINGS_KEY)
    const value = setting?.value
    const trustedKeys = Array.isArray(value?.trustedKeys) ? value.trustedKeys.filter((key) => key && normalizePublicKey(key.publicKey) === key.publicKey && typeof key.name === 'string') : []
    return { requireSignatures: value?.requireSignatures === true, trustedKeys }
  }

  /** @param {SigningSettings} settings */
  async saveSettings(settings) {
    await Database.models.setting.upsert({ key: SETTINGS_KEY, value: { id: SETTINGS_KEY, ...settings } })
  }

  /**
   * @template T
   * @param {(settings: SigningSettings) => Promise<T>} fn
   * @returns {Promise<T>}
   */
  update(fn) {
    const result = this.writeQueue.then(async () => {
      const settings = await this.getSettings()
      const value = await fn(settings)
      await this.saveSettings(settings)
      return value
    })
    this.writeQueue = result.then(
      () => {},
      () => {}
    )
    return result
  }

  /** @returns {Promise<{ requireSignatures: boolean, trustedKeys: { publicKey: string, keyId: string, name: string, addedAt: number }[] }>} */
  async toJSON() {
    const settings = await this.getSettings()
    return {
      requireSignatures: settings.requireSignatures,
      trustedKeys: settings.trustedKeys.map((key) => ({ publicKey: key.publicKey, keyId: getKeyId(key.publicKey), name: key.name, addedAt: key.addedAt }))
    }
  }

  /** @param {*} value */
  setRequireSignatures(value) {
    if (typeof value !== 'boolean') return Promise.reject(new PluginError(400, 'requireSignatures must be true or false'))
    return this.update(async (settings) => {
      settings.requireSignatures = value
      Logger.info(`[PluginSigningManager] Plugin signatures are ${value ? 'now required' : 'no longer required'}`)
    })
  }

  /**
   * @param {Object} input
   * @param {*} input.publicKey base64 Ed25519 public key
   * @param {*} input.name who the key belongs to
   */
  addTrustedKey({ publicKey, name } = {}) {
    const key = normalizePublicKey(publicKey)
    if (!key) return Promise.reject(new PluginError(400, 'Enter a public key: 44 characters of base64, as the plugin author published it'))
    const trimmedName = typeof name === 'string' ? name.trim() : ''
    if (!trimmedName) return Promise.reject(new PluginError(400, 'Enter a name for the key'))
    if (trimmedName.length > KEY_NAME_MAX_LENGTH) return Promise.reject(new PluginError(400, `The name can be at most ${KEY_NAME_MAX_LENGTH} characters`))
    return this.update(async (settings) => {
      if (settings.trustedKeys.some((trusted) => trusted.publicKey === key)) throw new PluginError(409, 'This key is already trusted')
      if (settings.trustedKeys.some((trusted) => compactKeyId(getKeyId(trusted.publicKey)) === compactKeyId(getKeyId(key)))) throw new PluginError(409, 'A trusted key has the same key id')
      if (settings.trustedKeys.length >= MAX_TRUSTED_KEYS) throw new PluginError(400, `There can be at most ${MAX_TRUSTED_KEYS} trusted keys`)
      settings.trustedKeys.push({ publicKey: key, name: trimmedName, addedAt: Date.now() })
      Logger.info(`[PluginSigningManager] Trusted plugin signing key ${getKeyId(key)} ("${trimmedName}")`)
    })
  }

  /** @param {string} keyId key id with or without spaces, see utils/pluginSignature.getKeyId */
  removeTrustedKey(keyId) {
    const wanted = typeof keyId === 'string' ? compactKeyId(keyId.toLowerCase()) : ''
    return this.update(async (settings) => {
      const index = settings.trustedKeys.findIndex((trusted) => compactKeyId(getKeyId(trusted.publicKey)) === wanted)
      if (index < 0) throw new PluginError(404, 'Trusted key not found')
      const [removed] = settings.trustedKeys.splice(index, 1)
      Logger.info(`[PluginSigningManager] No longer trusting plugin signing key ${getKeyId(removed.publicKey)} ("${removed.name}")`)
    })
  }
}

module.exports = new PluginSigningManager()
module.exports.SETTINGS_KEY = SETTINGS_KEY
module.exports.MAX_TRUSTED_KEYS = MAX_TRUSTED_KEYS
