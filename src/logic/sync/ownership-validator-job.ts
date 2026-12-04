import { IBaseComponent } from '@well-known-components/interfaces'
import { AppComponents } from '../../types'
import { AvatarInfo, Entity, EntityType } from '@dcl/schemas'
import { Sync } from '../../types'
import { Profile } from 'dcl-catalyst-client/dist/client/specs/lambdas-client'
import { interruptibleSleep } from '../../utils/timer'
import { isAddressPointer } from '../../utils/pointers'

// Timing constants
const TEN_MINUTES_MS = 10 * 60 * 1000

// Batch processing constants
const BATCH_SIZE = 50 // Profiles per Catalyst API call
const INTER_BATCH_DELAY_MS = 100 // Delay between batches (also yields to event loop)

export async function createOwnershipValidatorJob(
  components: Pick<
    AppComponents,
    'logs' | 'config' | 'catalyst' | 'profilesCache' | 'profileSanitizer' | 'db' | 'metrics'
  >
): Promise<IBaseComponent> {
  const { logs, config, catalyst, profilesCache, profileSanitizer, db, metrics } = components

  const VALIDATION_INTERVAL_MS = (await config.getNumber('PROFILES_OWNERSHIP_VALIDATION_INTERVAL_MS')) || TEN_MINUTES_MS
  const logger = logs.getLogger('ownership-validator-job')

  // Lifecycle state
  let running = false
  let abortController: AbortController | null = null
  let loopPromise: Promise<void> | null = null

  function shouldUpdateProfile(currentStoredProfile: Profile, profileFetched: Profile): boolean {
    // Different deployment - update if sanitized is newer
    if (currentStoredProfile.timestamp !== profileFetched.timestamp) {
      return profileFetched.timestamp! > currentStoredProfile.timestamp!
    }

    // Same deployment - check for ownership changes (a name transferred away, items removed)
    if (
      Boolean(currentStoredProfile.avatars?.[0]?.hasClaimedName) !==
      Boolean(profileFetched.avatars?.[0]?.hasClaimedName)
    ) {
      return true
    }

    const originalAvatar = currentStoredProfile.avatars?.[0]?.avatar as AvatarInfo
    const sanitizedAvatar = profileFetched.avatars?.[0]?.avatar as AvatarInfo

    if (!originalAvatar || !sanitizedAvatar) {
      return false
    }

    const originalWearables = (originalAvatar.wearables || []).map((wearable) => wearable.toLowerCase())
    const sanitizedWearables = (sanitizedAvatar.wearables || []).map((wearable) => wearable.toLowerCase())
    const originalEmotes = (originalAvatar.emotes || []).map(({ urn, slot }) => `${urn}-${slot}`.toLowerCase())
    const sanitizedEmotes = (sanitizedAvatar.emotes || []).map(({ urn, slot }) => `${urn}-${slot}`.toLowerCase())

    return (
      originalWearables.length !== sanitizedWearables.length ||
      originalEmotes.length !== sanitizedEmotes.length ||
      !originalWearables.every((wearable) => sanitizedWearables.includes(wearable)) ||
      !originalEmotes.every((emote) => sanitizedEmotes.includes(emote))
    )
  }

  function prepareDbEntity(profile: Entity): Sync.ProfileDbEntity {
    return {
      id: profile.id,
      type: EntityType.PROFILE,
      pointer: profile.pointers[0].toLowerCase(),
      timestamp: profile.timestamp,
      content: profile.content,
      metadata: profile.metadata,
      localTimestamp: Date.now()
    }
  }

  async function fetchAndUpdateProfiles(pointers: string[], abortSignal: AbortSignal): Promise<number> {
    if (pointers.length === 0 || abortSignal.aborted) {
      return 0
    }

    // Keyed by the requested pointer rather than by the identity metadata
    const sanitizedMap = await catalyst.getProfiles(pointers)

    if (sanitizedMap.size === 0) {
      logger.warn('No profiles returned from lamb2', { requestedCount: pointers.length })
      return 0
    }

    const cachedMap = profilesCache.getMany(pointers)
    const cachedEntries = Array.from(cachedMap.entries())
    const mappedProfiles = profileSanitizer.mapEntitiesToProfiles(cachedEntries.map(([_, entity]) => entity))
    const originalProfileMap = new Map<string, Profile>()
    cachedEntries.forEach(([pointer], index) => {
      originalProfileMap.set(pointer, mappedProfiles[index])
    })

    const entitiesToUpdate: Entity[] = []
    const pendingDbUpdates: Sync.ProfileDbEntity[] = []

    for (const pointer of pointers) {
      if (abortSignal.aborted) {
        break
      }

      // A default profile is pointed at by name, which a catalyst response cannot be attributed to,
      // so there is nothing to validate it against
      if (!isAddressPointer(pointer)) {
        continue
      }

      const originalProfile = originalProfileMap.get(pointer)
      const sanitizedProfile = sanitizedMap.get(pointer.toLowerCase())

      if (!sanitizedProfile) {
        logger.warn('Skipping validation, no matching profile returned', { pointer })
        continue
      }

      if (originalProfile && shouldUpdateProfile(originalProfile, sanitizedProfile)) {
        logger.info('Profile update required', { pointer })

        const curatedProfile = catalyst.convertLambdasProfileToEntity(sanitizedProfile)

        if (!curatedProfile) {
          logger.error('Failed to convert sanitized profile to entity', { pointer })
          continue
        }

        entitiesToUpdate.push(curatedProfile)
        pendingDbUpdates.push(prepareDbEntity(curatedProfile))
      }
    }

    // A curated profile usually keeps its deployment timestamp, so a newer-only write would discard it
    if (entitiesToUpdate.length > 0) {
      profilesCache.setManyIfNotOlder(entitiesToUpdate)
    }

    if (pendingDbUpdates.length > 0) {
      try {
        const updatedPointers = await db.bulkUpsertProfilesIfNotOlder(pendingDbUpdates)
        logger.debug('Bulk upserted profiles', {
          attempted: pendingDbUpdates.length,
          actuallyUpdated: updatedPointers.length
        })
        return updatedPointers.length
      } catch (error: any) {
        logger.error('Failed to bulk upsert profiles', {
          error: error.message,
          profileCount: pendingDbUpdates.length
        })
        return 0
      }
    }

    return pendingDbUpdates.length
  }

  function splitIntoBatches<T>(items: T[], batchSize: number): T[][] {
    const batches: T[][] = []
    for (let i = 0; i < items.length; i += batchSize) {
      batches.push(items.slice(i, i + batchSize))
    }
    return batches
  }

  async function runValidationCycle(abortSignal: AbortSignal): Promise<void> {
    const startTime = Date.now()

    // Get all pointers from hot cache
    const allPointers = profilesCache.getAllPointers()

    if (allPointers.length === 0) {
      logger.debug('No profiles in cache to validate')
      return
    }

    logger.info('Starting validation cycle', { totalProfiles: allPointers.length })

    const batches = splitIntoBatches(allPointers, BATCH_SIZE)
    let totalUpdated = 0

    for (const batch of batches) {
      if (abortSignal.aborted) break

      const profilesUpdatedCount = await fetchAndUpdateProfiles(batch, abortSignal)
      totalUpdated += profilesUpdatedCount

      // Delay between batches (also yields to event loop)
      if (!abortSignal.aborted) {
        await interruptibleSleep(INTER_BATCH_DELAY_MS, abortSignal)
      }
    }

    const durationSeconds = (Date.now() - startTime) / 1000

    // Report metrics
    metrics.observe('ownership_validation_cycle_duration_seconds', {}, durationSeconds)
    metrics.observe('ownership_validation_profiles_validated', {}, allPointers.length)
    metrics.increment('ownership_validation_profiles_updated_total', {}, totalUpdated)

    logger.info('Ownership validation cycle complete', {
      totalProfiles: allPointers.length,
      updatedProfiles: totalUpdated,
      durationSeconds: durationSeconds.toFixed(2),
      durationMinutes: (durationSeconds / 60).toFixed(2)
    })
  }

  async function validationLoop(startedFn: () => boolean, abortSignal: AbortSignal): Promise<void> {
    // Wait for all components (including pg migrations) to be ready
    logger.debug('Waiting for all components to start')
    while (!startedFn() && !abortSignal.aborted) {
      await interruptibleSleep(100, abortSignal)
    }

    if (abortSignal.aborted) {
      logger.debug('Validation loop aborted before components were ready')
      return
    }

    logger.debug('All components started, beginning validation loop')

    while (running && !abortSignal.aborted) {
      await runValidationCycle(abortSignal).catch((error) => {
        logger.error('Validation cycle failed', { error: error.message })
      })

      // Wait full interval after cycle completion
      if (!abortSignal.aborted && running) {
        await interruptibleSleep(VALIDATION_INTERVAL_MS, abortSignal)
      }
    }

    if (abortSignal.aborted) {
      logger.debug('Validation loop aborted')
    }
  }

  async function start(startOptions: IBaseComponent.ComponentStartOptions): Promise<void> {
    // Curating profiles is profile-sync work: an instance with sync off must not run it.
    if ((await config.getString('DISABLE_PROFILE_SYNC')) === 'true') {
      logger.info('Profile sync is disabled, skipping ownership validation')
      return
    }

    logger.info('Starting ownership validator', {
      intervalMs: VALIDATION_INTERVAL_MS,
      batchSize: BATCH_SIZE
    })

    running = true
    abortController = new AbortController()
    loopPromise = validationLoop(startOptions.started, abortController.signal)
  }

  async function stop(): Promise<void> {
    logger.info('Stopping ownership validator')
    running = false

    // Signal abort to stop the loop
    if (abortController) {
      abortController.abort()
    }

    // Wait for current cycle to finish
    if (loopPromise) {
      await loopPromise.catch(() => {})
    }

    logger.info('Ownership validator stopped')
  }

  return {
    start,
    stop
  }
}
