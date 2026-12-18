/**
 * Plugin signatures as text. The server checks the signatures; this only shows them.
 */

/**
 * @param {string|null} publicKey base64 public key
 * @param {{ publicKey: string, name: string }[]} trustedKeys
 * @returns {string|null} the name the root user gave the key, if it is trusted
 */
export function getTrustedKeyName(publicKey, trustedKeys) {
  if (!publicKey) return null
  return (trustedKeys || []).find((key) => key.publicKey === publicKey)?.name || null
}

/**
 * @param {{ publicKey: string, keyId: string }} key
 * @param {{ publicKey: string, name: string }[]} trustedKeys
 * @param {{ $strings: Object<string, string>, $getString: (key: string, subs: string[]) => string }} vm
 * @returns {string} e.g. "Signed by Jane (key 1a2b 3c4d 5e6f 7a8b)" or "Signed with key 1a2b 3c4d 5e6f 7a8b"
 */
export function describeSigningKey(key, trustedKeys, vm) {
  const name = getTrustedKeyName(key.publicKey, trustedKeys)
  return name ? vm.$getString('LabelPluginSignedByTrusted', [name, key.keyId]) : vm.$getString('LabelPluginSignedByKey', [key.keyId])
}

/**
 * @param {{ status: 'unsigned'|'valid'|'invalid', publicKey: string|null, keyId: string|null, error: string|null }|null} signature from the server
 * @param {{ publicKey: string, name: string }[]} trustedKeys
 * @param {{ $strings: Object<string, string>, $getString: (key: string, subs: string[]) => string }} vm
 * @returns {{ icon: string, text: string, tone: 'trusted'|'signed'|'unsigned'|'invalid' }|null} null when there is no signature to show, e.g. for development plugins
 */
export function describeSignature(signature, trustedKeys, vm) {
  if (!signature) return null
  if (signature.status === 'invalid') return { icon: 'gpp_bad', text: vm.$getString('LabelPluginSignatureInvalid', [signature.error]), tone: 'invalid' }
  if (signature.status !== 'valid') return { icon: 'remove_moderator', text: vm.$strings.LabelPluginNotSigned, tone: 'unsigned' }
  const isTrusted = !!getTrustedKeyName(signature.publicKey, trustedKeys)
  return { icon: isTrusted ? 'verified_user' : 'shield', text: describeSigningKey(signature, trustedKeys, vm), tone: isTrusted ? 'trusted' : 'signed' }
}

/** Text color of each tone */
export const SIGNATURE_TONE_CLASSES = {
  trusted: 'text-success',
  signed: 'text-gray-200',
  unsigned: 'text-gray-400',
  invalid: 'text-error'
}
