import { IDbComponent } from '../../../src/types'

export function createDbMockComponent(): jest.Mocked<IDbComponent> {
  return {
    getSortedRegistriesByPointers: jest.fn(),
    getRegistryById: jest.fn(),
    insertRegistry: jest.fn(),
    upsertRegistryBundle: jest.fn(),
    updateRegistryVersionWithBuildDate: jest.fn(),
    getRelatedRegistries: jest.fn(),
    deleteRegistries: jest.fn(),
    getSortedRegistriesByOwner: jest.fn(),
    updateRegistriesStatus: jest.fn(),
    undeployRegistries: jest.fn(),
    getBatchOfDeprecatedRegistriesOlderThan: jest.fn(),
    insertHistoricalRegistry: jest.fn(),
    getSortedHistoricalRegistriesByOwner: jest.fn(),
    getHistoricalRegistryById: jest.fn(),
    upsertProfileIfNewer: jest.fn(),
    bulkUpsertProfilesIfNewer: jest.fn().mockResolvedValue([]),
    updateProfilesMetadataOfSameDeployment: jest.fn().mockResolvedValue([]),
    getProfileByPointer: jest.fn(),
    getProfilesByPointers: jest.fn(),
    getLatestProfileTimestamp: jest.fn(),
    markSnapshotProcessed: jest.fn(),
    isSnapshotProcessed: jest.fn(),
    insertFailedProfileFetch: jest.fn(),
    deleteFailedProfileFetch: jest.fn(),
    updateFailedProfileFetchRetry: jest.fn(),
    getFailedProfileFetches: jest.fn(),
    getFailedProfileFetchByEntityId: jest.fn(),
    // World spawn coordinate methods
    getSpawnCoordinate: jest.fn(),
    upsertSpawnCoordinate: jest.fn(),
    deleteSpawnCoordinate: jest.fn(),
    getProcessedWorldParcels: jest.fn(),
    getWorldBoundingRectangle: jest.fn(),
    // Atomic operations
    getWorldManifestData: jest.fn(),
    setSpawnCoordinate: jest.fn(),
    recalculateSpawnCoordinate: jest.fn(),
    undeployWorldScenes: jest.fn(),
    undeployWorldByName: jest.fn(),
    persistRegistryInTransaction: jest.fn(),
    // Denylist methods
    getDenylist: jest.fn(),
    addDenylistEntry: jest.fn(),
    removeDenylistEntry: jest.fn()
  }
}
