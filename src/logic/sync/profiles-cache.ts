import { ILRUNormalizedCache } from '../../adapters/lru-cache'
import { IProfilesCacheComponent, Sync, AppComponents } from '../../types'
import { Entity } from '@dcl/schemas'

const FIVE_MINUTES_MS = 5 * 60 * 1000

/**
 * Rapid access in-memory cache (LRU) for most frequently accessed profiles.
 * Wraps an LRU cache with timestamp-based comparison logic.
 *
 * @export
 * @param {ILRUNormalizedCache<Sync.CacheEntry>} cache - The underlying LRU cache instance
 * @param {Pick<AppComponents, 'metrics'>} components - Components including metrics for reporting
 * @return {*}  {IProfilesCacheComponent}
 */
export function createProfilesCacheComponent(
  cache: ILRUNormalizedCache<Sync.CacheEntry>,
  components: Pick<AppComponents, 'metrics'>
): IProfilesCacheComponent {
  const { metrics } = components

  // periodic metrics report — unref so this timer doesn't prevent process exit
  setInterval(() => {
    const currentSize = cache.size()
    const maxSize = cache.maxSize()
    metrics.observe('profiles_cache_max_size', {}, maxSize)
    metrics.observe('profiles_cache_allocated_size', {}, currentSize)
  }, FIVE_MINUTES_MS).unref()

  function get(pointer: string): Entity | undefined {
    const entry = cache.get(pointer.toLowerCase())
    return entry?.profile
  }

  function getMany(pointers: string[]): Map<string, Entity> {
    const results = new Map<string, Entity>()
    for (const pointer of pointers) {
      const normalizedPointer = pointer.toLowerCase()
      const entry = cache.get(normalizedPointer)
      if (entry) {
        results.set(normalizedPointer, entry.profile)
      }
    }
    return results
  }

  /**
   * Set a profile in the hot cache if it is newer than the existing one.
   * Returns false if the profile is not newer than the existing one.
   *
   * @param {string} pointer
   * @param {Entity} profile
   * @return {*}  {boolean}
   */
  function setIfNewer(pointer: string, profile: Entity): boolean {
    const key = pointer.toLowerCase()
    const existing = cache.get(key)

    if (existing && existing.profile.timestamp >= profile.timestamp) {
      return false
    }

    const entry: Sync.CacheEntry = {
      profile,
      localTimestamp: Date.now()
    }

    cache.set(key, entry)
    return true
  }

  function setManyIfNewer(profiles: Entity[]): void {
    for (const profile of profiles) {
      if (profile.pointers.length > 0) {
        setIfNewer(profile.pointers[0], profile)
      }
    }
  }

  /**
   * Like `setManyIfNewer`, but also replaces the entry of the same deployment (same timestamp and entity
   * id). Curating a profile keeps its deployment and changes what it carries, so a newer-only write
   * would drop it; another deployment with the same timestamp is never replaced.
   */
  function setManyIfNewerOrSameEntity(profiles: Entity[]): void {
    for (const profile of profiles) {
      if (profile.pointers.length === 0) {
        continue
      }

      const key = profile.pointers[0].toLowerCase()
      const existing = cache.get(key)?.profile
      const isNewer = !existing || existing.timestamp < profile.timestamp
      const isSameEntity = existing?.timestamp === profile.timestamp && existing.id === profile.id

      if (isNewer || isSameEntity) {
        cache.set(key, { profile, localTimestamp: Date.now() })
      }
    }
  }

  function has(pointer: string): boolean {
    return cache.has(pointer.toLowerCase())
  }

  function getAllPointers(): string[] {
    return cache.keys()
  }

  return {
    get,
    getMany,
    setIfNewer,
    setManyIfNewer,
    setManyIfNewerOrSameEntity,
    has,
    getAllPointers
  }
}
