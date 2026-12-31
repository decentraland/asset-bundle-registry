/**
 * The `intent` an explorer sets as part of the comms handshake. This service never reads `intent`, and
 * its own clients sign empty metadata, so a request carrying this value is not a deliberate call here.
 */
export const EXPLORER_COMMS_HANDSHAKE_INTENT = 'dcl:explorer:comms-handshake'

/**
 * Whether the signed-fetch metadata a request delivers declares the explorer comms-handshake intent.
 *
 * `metadataValidator` runs before the signature is verified, so this inspects delivered metadata and a
 * match is a 400 before any catalyst round-trip.
 *
 * `some` over every entry, folding key and value, is defensive rather than load-bearing here: this
 * middleware sets no `canonicalMetadataKeys`, so it accepts only the 6.x payload, where the metadata
 * bytes are signed verbatim -- a re-cased `Intent` key or value would change the signature and fail to
 * verify, so a replayed handshake arrives in its canonical lowercase spelling. The fold costs nothing
 * and keeps the predicate correct if the accepted payload shape ever widens. A field present but not a
 * string is treated as not matching.
 */
export function declaresCommsHandshakeIntent(metadata: Record<string, unknown>): boolean {
  return Object.entries(metadata).some(
    ([key, value]) =>
      key.toLowerCase() === 'intent' &&
      typeof value === 'string' &&
      value.toLowerCase() === EXPLORER_COMMS_HANDSHAKE_INTENT
  )
}
