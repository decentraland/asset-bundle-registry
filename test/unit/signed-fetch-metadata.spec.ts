import { declaresCommsHandshakeIntent, EXPLORER_COMMS_HANDSHAKE_INTENT } from '../../src/logic/signed-fetch-metadata'

describe('declaresCommsHandshakeIntent', () => {
  describe('when it reports the handshake intent is present', () => {
    it.each([
      [
        'its canonical spelling, with the explorer signer',
        { signer: 'dcl:explorer', intent: EXPLORER_COMMS_HANDSHAKE_INTENT }
      ],
      ['a re-cased value', { intent: 'DCL:Explorer:Comms-Handshake' }],
      ['a re-cased key', { Intent: EXPLORER_COMMS_HANDSHAKE_INTENT }]
    ])('returns true for %s', (_name, metadata) => {
      expect(declaresCommsHandshakeIntent(metadata as Record<string, unknown>)).toBe(true)
    })
  })

  describe('when it reports the handshake intent is absent', () => {
    it.each([
      ['the empty metadata the real client sends', {}],
      ['another signer with no intent', { signer: 'dcl:explorer' }],
      ['a different, deliberate intent', { intent: 'dcl:builder:change-permissions' }],
      ['a non-string intent', { intent: 42 }]
    ])('returns false for %s', (_name, metadata) => {
      expect(declaresCommsHandshakeIntent(metadata as Record<string, unknown>)).toBe(false)
    })
  })
})
