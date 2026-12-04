import { IBaseComponent } from '@well-known-components/interfaces'
import { AppComponents } from '../../types'
import { Avatar, AvatarInfo, Entity, EntityType, Profile as EntityProfile } from '@dcl/schemas'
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

  function hasAvatarOwnershipChanged(original: Avatar | undefined, sanitized: Avatar | undefined): boolean {
    if (Boolean(original?.hasClaimedName) !== Boolean(sanitized?.hasClaimedName)) {
      return true
    }

    const originalAvatar = original?.avatar as AvatarInfo | undefined
    const sanitizedAvatar = sanitized?.avatar as AvatarInfo | undefined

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

  /** Whether lambdas, which drops what the owner no longer holds, disagrees with the stored deployment. */
  function hasOwnershipChanged(currentStoredProfile: Profile, profileFetched: Profile): boolean {
    const originalAvatars = currentStoredProfile.avatars ?? []
    const sanitizedAvatars = profileFetched.avatars ?? []

    return originalAvatars.some((avatar, index) =>
      hasAvatarOwnershipChanged(avatar as Avatar, sanitizedAvatars[index] as Avatar | undefined)
    )
  }

  /**
   * The stored deployment with only what ownership decides taken from lambdas: the claimed name, the
   * wearables and the emotes. Its id, timestamp, content and the rest of its metadata stay as deployed.
   */
  function withOwnershipFrom(storedEntity: Entity, profileFetched: Profile): Entity {
    const metadata = storedEntity.metadata as EntityProfile
    const fetchedAvatars = profileFetched.avatars ?? []

    return {
      ...storedEntity,
      metadata: {
        ...metadata,
        avatars: metadata.avatars.map((avatar, index) => {
          const fetchedAvatar = fetchedAvatars[index]

          if (!fetchedAvatar) {
            return avatar
          }

          return {
            ...avatar,
            hasClaimedName: Boolean(fetchedAvatar.hasClaimedName),
            avatar: {
              ...avatar.avatar,
              wearables: fetchedAvatar.avatar?.wearables ?? [],
              emotes: fetchedAvatar.avatar?.emotes ?? []
            }
          }
        })
      }
    }
  }

  type Curation = { kind: 'newer-deployment' | 'same-deployment'; entity: Entity }

  /**
   * What to write for a cached profile, or undefined when the cache is already right. A newer
   * deployment replaces it; the same deployment is patched in place. Lambdas serving another deployment
   * with the same timestamp (a node lagging behind a tie) is skipped, since neither is known to win.
   */
  function curate(
    pointer: string,
    storedEntity: Entity,
    storedProfile: Profile,
    profileFetched: Profile
  ): Curation | undefined {
    if (!Number.isFinite(profileFetched.timestamp) || profileFetched.timestamp! < storedEntity.timestamp) {
      return undefined
    }

    const fetchedEntity = catalyst.convertLambdasProfileToEntity(profileFetched)

    if (!fetchedEntity) {
      logger.error('Failed to convert sanitized profile to entity', { pointer })
      return undefined
    }

    if (profileFetched.timestamp! > storedEntity.timestamp) {
      return { kind: 'newer-deployment', entity: fetchedEntity }
    }

    if (fetchedEntity.id !== storedEntity.id) {
      logger.warn('Skipping curation, lambdas served another deployment with the same timestamp', {
        pointer,
        storedEntityId: storedEntity.id,
        fetchedEntityId: fetchedEntity.id
      })
      return undefined
    }

    return hasOwnershipChanged(storedProfile, profileFetched)
      ? { kind: 'same-deployment', entity: withOwnershipFrom(storedEntity, profileFetched) }
      : undefined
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

  /** Persist a newer deployment, reconciling ownership if another worker already stored it. */
  async function writeNewerDeployments(entities: Entity[]): Promise<number> {
    if (entities.length === 0) {
      return 0
    }

    try {
      const profiles = entities.map(prepareDbEntity)
      const insertedPointers = await db.bulkUpsertProfilesIfNewer(profiles)
      const inserted = new Set(insertedPointers.map((pointer) => pointer.toLowerCase()))
      const skipped = profiles.filter((profile) => !inserted.has(profile.pointer))
      const reconciledPointers = skipped.length > 0 ? await db.updateProfilesMetadataOfSameDeployment(skipped) : []

      // Publish even if a different or newer database deployment rejected reconciliation. If either
      // write throws, keep the old cache entry so the next cycle rediscovers and retries the work.
      profilesCache.setManyIfNewer(entities)
      return insertedPointers.length + reconciledPointers.length
    } catch (error: any) {
      logger.error('Failed to bulk upsert profiles', { error: error.message, profileCount: entities.length })
      return 0
    }
  }

  /**
   * A curated deployment updates the database row first, and only what it accepted reaches the cache: a
   * cache already holding the curation would hide a failed write from every later cycle.
   */
  async function writeCuratedDeployments(entities: Entity[]): Promise<number> {
    if (entities.length === 0) {
      return 0
    }

    let updatedPointers: string[]
    try {
      updatedPointers = await db.updateProfilesMetadataOfSameDeployment(entities.map(prepareDbEntity))
    } catch (error: any) {
      logger.error('Failed to update curated profiles', { error: error.message, profileCount: entities.length })
      return 0
    }

    const accepted = new Set(updatedPointers.map((pointer) => pointer.toLowerCase()))
    profilesCache.setManyIfNewerOrSameEntity(
      entities.filter((entity) => accepted.has(entity.pointers[0].toLowerCase()))
    )

    logger.debug('Updated curated profiles', { attempted: entities.length, actuallyUpdated: updatedPointers.length })
    return updatedPointers.length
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

    const newerDeployments: Entity[] = []
    const sameDeployments: Entity[] = []

    for (const pointer of pointers) {
      if (abortSignal.aborted) {
        break
      }

      // A default profile is pointed at by name, which a catalyst response cannot be attributed to,
      // so there is nothing to validate it against
      if (!isAddressPointer(pointer)) {
        continue
      }

      const storedEntity = cachedMap.get(pointer)
      const originalProfile = originalProfileMap.get(pointer)
      const sanitizedProfile = sanitizedMap.get(pointer.toLowerCase())

      if (!sanitizedProfile) {
        logger.warn('Skipping validation, no matching profile returned', { pointer })
        continue
      }

      if (!storedEntity || !originalProfile) {
        continue
      }

      const curation = curate(pointer, storedEntity, originalProfile, sanitizedProfile)

      if (curation) {
        logger.info('Profile update required', { pointer, kind: curation.kind })
        ;(curation.kind === 'newer-deployment' ? newerDeployments : sameDeployments).push(curation.entity)
      }
    }

    const [newerWritten, sameWritten] = await Promise.all([
      writeNewerDeployments(newerDeployments),
      writeCuratedDeployments(sameDeployments)
    ])

    return newerWritten + sameWritten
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
