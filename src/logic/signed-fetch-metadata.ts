/**
 * The `intent` an explorer sets as part of the comms handshake. This service never reads `intent`, and
 * its own clients sign empty metadata, so a request carrying this value is not a deliberate call here.
 */
export const EXPLORER_COMMS_HANDSHAKE_INTENT = 'dcl:explorer:comms-handshake'

/**
 * Whether verified signed-fetch metadata declares the explorer comms-handshake intent.
 *
 * `some` over every entry rather than a direct lookup, and case folded on key and value, because the
 * signed payload is lowercased before signing: a re-cased `Intent` key or value keeps a valid signature
 * and must not read as absent. This mirrors how `rejectIfSigner` refuses a non-canonical signer rather
 * than folding it. A field that is present but not a string is treated as not matching.
 */
export function declaresCommsHandshakeIntent(metadata: Record<string, unknown>): boolean {
  return Object.entries(metadata).some(
    ([key, value]) =>
      key.toLowerCase() === 'intent' &&
      typeof value === 'string' &&
      value.toLowerCase() === EXPLORER_COMMS_HANDSHAKE_INTENT
  )
}
