import { Router } from '@dcl/http-server'
import { GlobalContext } from '../types'
import { getStatusHandler } from './handlers/get-service-status'
import { getActiveEntityHandler } from './handlers/get-active-entities'
import { rejectIfSigner, wellKnownComponents } from '@dcl/crypto-middleware'
import { getEntityStatusHandler, getEntitiesStatusHandler, getQueuesStatuses } from './handlers/get-entity-status'
import { bearerTokenMiddleware, errorHandler } from '@dcl/http-commons'
import { createRegistryHandler } from './handlers/post-registry'
import { flushCacheHandler } from '../logic/handlers/flush-cache-handler'
import { getEntityVersionsHandler } from './handlers/get-entity-versions'
import { getProfilesHandler } from './handlers/get-profiles'
import { getProfilesMetadataHandler } from './handlers/get-profiles-metadata'
import { getWorldManifestHandler } from './handlers/get-world-manifest'
import { getDenylistHandler } from './handlers/get-denylist'
import { postDenylistEntryHandler } from './handlers/post-denylist-entry'
import { deleteDenylistEntryHandler } from './handlers/delete-denylist-entry'
import { declaresCommsHandshakeIntent } from '../logic/signed-fetch-metadata'

// Built once: the predicate refuses a non-canonical signer rather than folding it, so it is safe to reuse.
const refuseSceneSigner = rejectIfSigner('decentraland-kernel-scene')

export async function setupRouter(globalContext: GlobalContext): Promise<Router<GlobalContext>> {
  const router = new Router<GlobalContext>()
  router.use(errorHandler)

  const signedFetchMiddleware = wellKnownComponents({
    fetcher: globalContext.components.fetch,
    optional: false,
    onError: (err: any) => ({
      error: err.message,
      message: 'This endpoint requires a signed fetch request. See ADR-44.'
    }),
    // Refuses scene-signed requests, and refuses a `signer` that is not already canonical rather
    // than comparing it — a padded or re-cased value would otherwise read as "not a scene". Also
    // refuses the explorer's ambient comms-handshake intent, which no deliberate caller here sends
    // and this service never reads; the intent check folds key and value for the same reason.
    metadataValidator: (metadata) => refuseSceneSigner(metadata) && !declaresCommsHandshakeIntent(metadata)
  })

  router.get('/status', getStatusHandler)
  router.post('/entities/active', getActiveEntityHandler)
  router.post('/entities/versions', getEntityVersionsHandler)
  router.get('/entities/status/:id', getEntityStatusHandler)
  router.get('/entities/status', signedFetchMiddleware, getEntitiesStatusHandler)
  router.get('/queues/status', getQueuesStatuses)
  router.get('/worlds/:worldName/manifest', getWorldManifestHandler)

  // A cache/DB miss on these hydrates from Catalyst and persists the result, so an instance
  // that holds no profiles must not expose them.
  const areProfilesDisabled = (await globalContext.components.config.getString('DISABLE_PROFILES')) === 'true'
  if (!areProfilesDisabled) {
    router.post('/profiles', getProfilesHandler)
    router.post('/profiles/metadata', getProfilesMetadataHandler)
  }

  router.get('/denylist', getDenylistHandler)
  router.post('/denylist/:entityId', signedFetchMiddleware, postDenylistEntryHandler)
  router.delete('/denylist/:entityId', signedFetchMiddleware, deleteDenylistEntryHandler)

  const adminToken = await globalContext.components.config.getString('API_ADMIN_TOKEN')

  if (!!adminToken) {
    router.post('/registry', bearerTokenMiddleware(adminToken), createRegistryHandler)
    router.delete('/flush-cache', bearerTokenMiddleware(adminToken), flushCacheHandler)
  }

  return router
}
