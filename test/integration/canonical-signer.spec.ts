import { Authenticator } from '@dcl/crypto'
import { AUTH_METADATA_HEADER } from '@dcl/crypto-middleware'
import { test } from '../components'
import { createRequestMaker, getAuthHeaders, getIdentity, Identity } from '../utils'

const SIGNED_METADATA = { signer: 'decentraland-kernel-scene' }
const DELIVERED_METADATA = JSON.stringify({ signer: 'Decentraland-Kernel-Scene' })
const RESPELLED_KEY_METADATA = { Signer: 'decentraland-kernel-scene' }

test('GET /entities/status with a scene signer', function ({ components }) {
  let identity: Identity
  let fetchLocally: any

  beforeAll(async function () {
    const { makeLocalRequest } = createRequestMaker(components)
    fetchLocally = makeLocalRequest
  })

  beforeEach(async function () {
    identity = await getIdentity()
  })

  it('should reject a request that signed the canonical signer but delivered a mixed-case spelling', async function () {
    // The signed payload joins the metadata verbatim, so its casing is covered by the signature.
    // Overwriting the header after signing therefore changes the bytes the signature was produced
    // over: the request no longer verifies, and it is refused before any case-sensitive comparison
    // downstream can be reached. This is the attack, not a mock: nothing here weakens the signature.
    const headers = getAuthHeaders('GET', '/entities/status', SIGNED_METADATA, (payload) =>
      Authenticator.signPayload(
        {
          ephemeralIdentity: identity.ephemeralIdentity,
          expiration: new Date(),
          authChain: identity.authChain.authChain
        },
        payload
      )
    )
    headers[AUTH_METADATA_HEADER] = DELIVERED_METADATA

    const response = await components.localFetch.fetch('/entities/status', { method: 'GET', headers })
    const parsedResponse = await response.json()

    // Two layers refuse this and the earlier one wins. `rejectIfSigner` refuses a signer that is
    // not already canonical, and `metadataValidator` runs before signature verification, so the
    // gate answers first with a 400. Re-casing after signing also breaks the signature, which
    // would produce a 401 a step later, but it never gets that far. Were neither in place, the
    // mixed-case spelling would fail a strict `!== 'decentraland-kernel-scene'` comparison and the
    // scene request would be read as a directly user-signed one.
    expect(response.status).toBe(400)
    expect(parsedResponse.error).toMatch(/^Invalid metadata content: /)
  })

  it('should reject a request that delivers the canonical signer exactly as signed', async function () {
    const response = await fetchLocally('GET', '/entities/status', identity, undefined, SIGNED_METADATA)
    const parsedResponse = await response.json()

    expect(response.status).toBe(400)
    expect(parsedResponse.error).toMatch(/^Invalid metadata content: /)
  })

  it('should reject a request that names the scene signer under a re-spelled `Signer` key', async function () {
    // Distinct from the mixed-case *value* above: here the value is already canonical and the *key*
    // is re-spelled. It is signed that way rather than rewritten afterwards, so the signature covers
    // the delivered bytes verbatim and the request is valid on the current 6.x payload — this is the
    // strict path, not the legacy one, and no part of the signature is weakened to reach it.
    //
    // A predicate that reads the exact key sees no `signer` at all and reads the field as absent, so
    // `rejectIfSigner` answered "allowed" for metadata that visibly names the signer it exists to
    // refuse, and the scene request reached the handler as an ordinary user-signed one. The guard
    // treats a key that case-folds to `signer` without being spelled exactly that as a rejection
    // rather than an absence, so the gate answers 400 before signature verification is reached.
    const response = await fetchLocally('GET', '/entities/status', identity, undefined, RESPELLED_KEY_METADATA)
    const parsedResponse = await response.json()

    expect(response.status).toBe(400)
    expect(parsedResponse.error).toMatch(/^Invalid metadata content: /)
  })

  it('should authenticate a request carrying no signer at all', async function () {
    const response = await fetchLocally('GET', '/entities/status', identity)
    const parsedResponse = await response.json()

    // Ordinary user traffic must be untouched by the guard: this gets all the way to the handler,
    // which reports no registries for this freshly generated identity.
    expect(response.status).toBe(200)
    expect(parsedResponse).toEqual([])
  })

  it('should reject a request carrying the explorer comms-handshake intent', async function () {
    // The explorer auto-signs this intent on every realm connect; this service never reads `intent`
    // and no deliberate caller here sends it, so the gate refuses it before signature verification,
    // the same 400 a scene signer gets.
    const metadata = { signer: 'dcl:explorer', intent: 'dcl:explorer:comms-handshake' }
    const response = await fetchLocally('GET', '/entities/status', identity, undefined, metadata)
    const parsedResponse = await response.json()

    expect(response.status).toBe(400)
    expect(parsedResponse.error).toMatch(/^Invalid metadata content: /)
  })

  it('should authenticate a request whose metadata carries a different, deliberate intent', async function () {
    // The guard refuses one ambient intent, not every request carrying an intent: a deliberate caller
    // reaches the handler, which reports no registries for this freshly generated identity.
    const metadata = { signer: 'dcl:explorer', intent: 'dcl:builder:change-permissions' }
    const response = await fetchLocally('GET', '/entities/status', identity, undefined, metadata)
    const parsedResponse = await response.json()

    expect(response.status).toBe(200)
    expect(parsedResponse).toEqual([])
  })
})
