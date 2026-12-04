import {
  IBaseComponent,
  IConfigComponent,
  ILoggerComponent,
  IMetricsComponent
} from '@well-known-components/interfaces'
import { Entity } from '@dcl/schemas'
import { Profile } from 'dcl-catalyst-client/dist/client/specs/lambdas-client'
import {
  ICatalystComponent,
  IDbComponent,
  IProfileSanitizerComponent,
  IProfilesCacheComponent
} from '../../../../src/types'
import { createLogMockComponent } from '../../mocks/logs'
import { createCatalystMockComponent } from '../../mocks/catalyst'
import { createProfilesCacheMockComponent } from '../../mocks/profiles-cache'
import { createConfigMockComponent } from '../../mocks/config'
import { createDbMockComponent } from '../../mocks/db'
import { createOwnershipValidatorJob } from '../../../../src/logic/sync/ownership-validator-job'
import { createProfileSanitizerComponent } from '../../../../src/logic/sync/profile-sanitizer'
import { createProfileEntity, createAvatarInfo, createFullAvatar } from '../../mocks/data/profiles'
import { createTestMetricsComponent } from '@dcl/metrics'
import { metricDeclarations } from '../../../../src/metrics'
import { createNormalizedLRUCache } from '../../../../src/adapters/lru-cache'
import { createProfilesCacheComponent } from '../../../../src/logic/sync/profiles-cache'
import { Sync } from '../../../../src/types'

const FIVE_MINUTES_MS = 5 * 60 * 1000 // 5 minutes

function createStartOptions(): IBaseComponent.ComponentStartOptions {
  return {
    started: () => true,
    live: () => true,
    getComponents: () => ({})
  }
}

function createTestProfile(overrides: Partial<Profile> & { timestamp?: number } = {}): Profile {
  return {
    avatars: [],
    ...overrides
  }
}

describe('ownership validator job', () => {
  let mockLogs: ILoggerComponent
  let mockConfig: IConfigComponent
  let mockCatalyst: ICatalystComponent
  let mockProfilesCache: IProfilesCacheComponent
  let profileSanitizer: IProfileSanitizerComponent
  let mockDb: IDbComponent
  let mockMetrics: IMetricsComponent<keyof typeof metricDeclarations>
  let component: IBaseComponent

  beforeEach(async () => {
    jest.useFakeTimers()

    mockLogs = createLogMockComponent()
    mockConfig = createConfigMockComponent()
    // Mock the validation interval
    mockConfig.getNumber = jest.fn().mockImplementation((key: string) => {
      if (key === 'PROFILES_OWNERSHIP_VALIDATION_INTERVAL_MS') return Promise.resolve(FIVE_MINUTES_MS)
      return Promise.resolve(undefined)
    })
    mockCatalyst = createCatalystMockComponent()
    mockProfilesCache = createProfilesCacheMockComponent()
    mockDb = createDbMockComponent()
    mockMetrics = createTestMetricsComponent(metricDeclarations)
    ;(mockConfig.requireString as jest.Mock).mockResolvedValue('https://profile-images.decentraland.org')

    profileSanitizer = await createProfileSanitizerComponent({
      catalyst: mockCatalyst,
      config: mockConfig,
      logs: mockLogs
    })
  })

  afterEach(async () => {
    if (component) {
      await component.stop?.()
    }
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  describe('when the cache trails a deployment already in the database', () => {
    const pointer = '0x1234567890123456789012345678901234567890'
    let stored: Sync.ProfileDbEntity
    let fetched: Entity
    let upsert: jest.Mock
    let reconcile: jest.Mock

    beforeEach(async () => {
      mockProfilesCache = createProfilesCacheComponent(createNormalizedLRUCache<Sync.CacheEntry>({ maxItems: 10 }), {
        metrics: mockMetrics
      })
      mockProfilesCache.setIfNewer(pointer, createProfileEntity({ timestamp: 1000, pointers: [pointer] }))
      const sanitizedAvatar = createFullAvatar({ userId: pointer, hasClaimedName: false }, 'bafkreinewer')
      fetched = createProfileEntity({
        id: 'bafkreinewer',
        timestamp: 2000,
        pointers: [pointer],
        metadata: { avatars: [sanitizedAvatar] }
      })
      stored = {
        ...fetched,
        pointer,
        localTimestamp: 1,
        metadata: {
          avatars: [
            {
              ...sanitizedAvatar,
              hasClaimedName: true,
              avatar: {
                ...sanitizedAvatar.avatar,
                wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
              }
            }
          ]
        }
      }
      ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValue(
        new Map([[pointer, { ...fetched.metadata, timestamp: fetched.timestamp }]])
      )
      ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValue(fetched)
      upsert = mockDb.bulkUpsertProfilesIfNewer as jest.Mock
      upsert.mockImplementation(async () => [])
      reconcile = mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock
      reconcile.mockImplementation(async ([profile]: Sync.ProfileDbEntity[]) => {
        stored = { ...stored, metadata: profile.metadata }
        return [pointer]
      })
      component = await createOwnershipValidatorJob({
        logs: mockLogs,
        config: mockConfig,
        catalyst: mockCatalyst,
        profilesCache: mockProfilesCache,
        profileSanitizer,
        db: mockDb,
        metrics: mockMetrics
      })
    })

    it('should correct ownership in the database and advance the cache across two cycles', async () => {
      await component.start?.(createStartOptions())
      await jest.advanceTimersByTimeAsync(0)
      expect(mockProfilesCache.get(pointer)).toEqual(fetched)

      await jest.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 1000)

      expect(stored.metadata.avatars[0]).toEqual(
        expect.objectContaining({
          hasClaimedName: false,
          avatar: expect.objectContaining({ wearables: [], emotes: [] })
        })
      )
      expect(reconcile).toHaveBeenCalledTimes(1)
    })

    it.each(['upsert', 'reconciliation'])('should retry a failed %s on the next cycle', async (failure) => {
      ;(failure === 'upsert' ? upsert : reconcile).mockRejectedValueOnce(new Error('database unavailable'))

      await component.start?.(createStartOptions())
      await jest.advanceTimersByTimeAsync(0)
      await jest.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 1000)

      expect(stored.metadata.avatars[0].hasClaimedName).toBe(false)
      expect(stored.metadata.avatars[0].avatar.wearables).toEqual([])
      expect(stored.metadata.avatars[0].avatar.emotes).toEqual([])
      expect(upsert).toHaveBeenCalledTimes(2)
      expect(mockProfilesCache.get(pointer)).toEqual(fetched)
    })
  })

  describe('when the component starts', () => {
    beforeEach(async () => {
      component = await createOwnershipValidatorJob({
        logs: mockLogs,
        config: mockConfig,
        catalyst: mockCatalyst,
        profilesCache: mockProfilesCache,
        profileSanitizer,
        db: mockDb,
        metrics: mockMetrics
      })
    })

    describe('and all components are ready', () => {
      describe('and there are no profiles in cache', () => {
        beforeEach(async () => {
          ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce([])

          await component.start?.(createStartOptions())
          // First cycle runs immediately when started() returns true
          await jest.advanceTimersByTimeAsync(0)
        })

        it('should not fetch profiles from catalyst', () => {
          expect(mockCatalyst.getProfiles).not.toHaveBeenCalled()
        })
      })

      describe('and there are profiles in cache', () => {
        let pointers: string[]

        beforeEach(() => {
          pointers = ['0x1234567890123456789012345678901234567890']
        })

        describe('and a cached pointer is a default profile name', () => {
          let warn: jest.Mock

          beforeEach(async () => {
            warn = (mockLogs.getLogger as jest.Mock)().warn as jest.Mock
            warn.mockClear()
            ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(['default5'])
            ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map())

            await component.start?.(createStartOptions())
            await jest.advanceTimersByTimeAsync(0)
          })

          it('should not warn about it, since it cannot be validated by design', () => {
            expect(warn).not.toHaveBeenCalledWith('Skipping validation, no matching profile returned', {
              pointer: 'default5'
            })
          })
        })

        describe('and fetching profiles from catalyst returns empty', () => {
          beforeEach(async () => {
            ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
            ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map())

            await component.start?.(createStartOptions())
            await jest.advanceTimersByTimeAsync(0)
          })

          // note: there is no way to delete profiles from Catalyst
          it('should not update any profiles', () => {
            expect(mockProfilesCache.setManyIfNewerOrSameEntity).not.toHaveBeenCalled()
            expect(mockDb.updateProfilesMetadataOfSameDeployment).not.toHaveBeenCalled()
            expect(mockDb.bulkUpsertProfilesIfNewer).not.toHaveBeenCalled()
          })
        })

        describe('and profiles are fetched successfully', () => {
          let storedEntity: Entity

          beforeEach(() => {
            storedEntity = createProfileEntity({
              id: 'bafkreistoredentity',
              timestamp: 1000,
              pointers: [pointers[0]],
              metadata: {
                avatars: [
                  createFullAvatar({
                    userId: pointers[0],
                    avatar: createAvatarInfo({
                      wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                      emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
                    })
                  })
                ]
              }
            })
          })

          describe('and no profiles need updating', () => {
            let fetchedProfile: Profile

            beforeEach(async () => {
              fetchedProfile = createTestProfile({
                timestamp: 1000,
                avatars: [
                  createFullAvatar({
                    userId: pointers[0],
                    avatar: createAvatarInfo({
                      wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                      emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
                    })
                  })
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should not update any profiles', () => {
              expect(mockProfilesCache.setManyIfNewerOrSameEntity).not.toHaveBeenCalled()
              expect(mockDb.updateProfilesMetadataOfSameDeployment).not.toHaveBeenCalled()
              expect(mockDb.bulkUpsertProfilesIfNewer).not.toHaveBeenCalled()
            })
          })

          describe('and a profile has a newer timestamp', () => {
            let fetchedProfile: Profile
            const newEntityId = 'bafkreifetchedentity'

            beforeEach(async () => {
              fetchedProfile = createTestProfile({
                timestamp: 2000,
                avatars: [
                  createFullAvatar(
                    {
                      userId: pointers[0],
                      ethAddress: pointers[0],
                      avatar: createAvatarInfo(
                        {
                          wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                          emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
                        },
                        newEntityId
                      )
                    },
                    newEntityId
                  )
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))
              ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                createProfileEntity({
                  id: newEntityId,
                  timestamp: 2000,
                  pointers: [pointers[0]],
                  metadata: fetchedProfile
                })
              )
              ;(mockDb.bulkUpsertProfilesIfNewer as jest.Mock).mockResolvedValueOnce([pointers[0]])

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should not use the same-deployment write, which could replace a fully synced row', () => {
              expect(mockDb.updateProfilesMetadataOfSameDeployment).not.toHaveBeenCalled()
            })

            it('should update profile in cache with entity constructed from lambdas profile', () => {
              expect(mockProfilesCache.setManyIfNewer).toHaveBeenCalledWith([
                expect.objectContaining({
                  id: newEntityId,
                  timestamp: 2000,
                  pointers: [pointers[0]]
                })
              ])
            })

            it('should update profile in db via bulk upsert', () => {
              expect(mockDb.bulkUpsertProfilesIfNewer).toHaveBeenCalledWith([
                expect.objectContaining({
                  id: newEntityId,
                  pointer: pointers[0],
                  timestamp: 2000
                })
              ])
            })
          })

          describe('and another worker already stored the newer deployment', () => {
            let newerEntity: Entity

            beforeEach(async () => {
              const fetchedProfile = createTestProfile({
                timestamp: 2000,
                avatars: [createFullAvatar({ userId: pointers[0], ethAddress: pointers[0] }, 'bafkreinewer')]
              })
              newerEntity = createProfileEntity({ id: 'bafkreinewer', timestamp: 2000, pointers: [pointers[0]] })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))
              ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(newerEntity)
              // The row is already there, so the newer-only upsert changes nothing
              ;(mockDb.bulkUpsertProfilesIfNewer as jest.Mock).mockResolvedValueOnce([])

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should still move the cache to the newer deployment', () => {
              expect(mockProfilesCache.setManyIfNewer).toHaveBeenCalledWith([newerEntity])
            })
          })

          describe('and fetched profile has different wearables', () => {
            let fetchedProfile: Profile
            const entityId = 'bafkreistoredentity'

            beforeEach(async () => {
              fetchedProfile = createTestProfile({
                timestamp: 1000,
                avatars: [
                  createFullAvatar(
                    {
                      userId: pointers[0],
                      ethAddress: pointers[0],
                      avatar: createAvatarInfo(
                        {
                          wearables: ['urn:decentraland:matic:collections-v2:should-persist'],
                          emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
                        },
                        entityId
                      )
                    },
                    entityId
                  )
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))
              ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                createProfileEntity({
                  id: entityId,
                  timestamp: 1000,
                  pointers: [pointers[0]],
                  metadata: fetchedProfile
                })
              )
              ;(mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock).mockResolvedValueOnce([pointers[0]])

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should update the profile in cache', () => {
              expect(mockProfilesCache.setManyIfNewerOrSameEntity).toHaveBeenCalledWith([
                expect.objectContaining({
                  id: entityId,
                  timestamp: 1000
                })
              ])
            })

            it('should update the profile in db via bulk upsert', () => {
              expect(mockDb.updateProfilesMetadataOfSameDeployment).toHaveBeenCalledWith([
                expect.objectContaining({
                  id: entityId,
                  pointer: pointers[0],
                  timestamp: 1000,
                  metadata: expect.objectContaining({
                    avatars: [
                      expect.objectContaining({
                        avatar: expect.objectContaining({
                          wearables: ['urn:decentraland:matic:collections-v2:should-persist']
                        })
                      })
                    ]
                  })
                })
              ])
            })
          })

          describe('and fetched profile has different emotes', () => {
            let fetchedProfile: Profile
            const entityId = 'bafkreistoredentity'

            beforeEach(async () => {
              fetchedProfile = createTestProfile({
                timestamp: 1000,
                avatars: [
                  createFullAvatar(
                    {
                      userId: pointers[0],
                      ethAddress: pointers[0],
                      avatar: createAvatarInfo(
                        {
                          wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                          emotes: [{ urn: 'urn:decentraland:matic:collections-v2:should-persist', slot: 0 }]
                        },
                        entityId
                      )
                    },
                    entityId
                  )
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))
              ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                createProfileEntity({
                  id: entityId,
                  timestamp: 1000,
                  pointers: [pointers[0]],
                  metadata: fetchedProfile
                })
              )
              ;(mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock).mockResolvedValueOnce([pointers[0]])

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should update the profile in cache', () => {
              expect(mockProfilesCache.setManyIfNewerOrSameEntity).toHaveBeenCalledWith([
                expect.objectContaining({
                  id: entityId,
                  timestamp: 1000
                })
              ])
            })

            it('should update the profile in db via bulk upsert', () => {
              expect(mockDb.updateProfilesMetadataOfSameDeployment).toHaveBeenCalledWith([
                expect.objectContaining({
                  id: entityId,
                  pointer: pointers[0],
                  timestamp: 1000,
                  metadata: expect.objectContaining({
                    avatars: [
                      expect.objectContaining({
                        avatar: expect.objectContaining({
                          emotes: [{ urn: 'urn:decentraland:matic:collections-v2:should-persist', slot: 0 }]
                        })
                      })
                    ]
                  })
                })
              ])
            })
          })

          describe('and the stored profile claims a name its owner no longer holds', () => {
            let fetchedProfile: Profile
            const entityId = 'bafkreistoredentity'

            beforeEach(async () => {
              const storedAvatar = (storedEntity.metadata as Profile).avatars[0]
              storedEntity = {
                ...storedEntity,
                content: [{ file: 'body.png', hash: 'bafkreibody' }],
                metadata: { avatars: [{ ...storedAvatar, name: 'Brai', hasClaimedName: true }] }
              }
              fetchedProfile = createTestProfile({
                timestamp: 1000,
                avatars: [
                  createFullAvatar(
                    {
                      userId: pointers[0],
                      ethAddress: pointers[0],
                      name: 'Brai',
                      hasClaimedName: false,
                      avatar: createAvatarInfo(
                        {
                          wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                          emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
                        },
                        entityId
                      )
                    },
                    entityId
                  )
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))
              ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                createProfileEntity({
                  id: entityId,
                  timestamp: 1000,
                  pointers: [pointers[0]],
                  metadata: fetchedProfile
                })
              )
              ;(mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock).mockResolvedValueOnce([pointers[0]])

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should replace the cached profile of the same deployment with the unclaimed name', () => {
              expect(mockProfilesCache.setManyIfNewerOrSameEntity).toHaveBeenCalledWith([
                expect.objectContaining({
                  id: entityId,
                  timestamp: 1000,
                  metadata: expect.objectContaining({
                    avatars: [expect.objectContaining({ name: 'Brai', hasClaimedName: false })]
                  })
                })
              ])
            })

            it('should keep the content of the stored deployment instead of the rebuilt entity', () => {
              expect(mockDb.updateProfilesMetadataOfSameDeployment).toHaveBeenCalledWith([
                expect.objectContaining({ content: [{ file: 'body.png', hash: 'bafkreibody' }] })
              ])
            })

            it('should replace the stored profile of the same deployment with the unclaimed name', () => {
              expect(mockDb.updateProfilesMetadataOfSameDeployment).toHaveBeenCalledWith([
                expect.objectContaining({
                  id: entityId,
                  pointer: pointers[0],
                  timestamp: 1000,
                  metadata: expect.objectContaining({
                    avatars: [expect.objectContaining({ hasClaimedName: false })]
                  })
                })
              ])
            })
          })

          describe('and the stored profile omits hasClaimedName while lambdas reports it as false', () => {
            beforeEach(async () => {
              const storedAvatar = (storedEntity.metadata as Profile).avatars[0]
              const { hasClaimedName: _omitted, ...avatarWithoutClaim } = storedAvatar
              storedEntity = { ...storedEntity, metadata: { avatars: [avatarWithoutClaim] } }
              const fetchedProfile = createTestProfile({
                timestamp: 1000,
                avatars: [
                  createFullAvatar({
                    userId: pointers[0],
                    hasClaimedName: false,
                    avatar: createAvatarInfo({
                      wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                      emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
                    })
                  })
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))
              // Same deployment, so only the ownership comparison can decide whether to write
              ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                createProfileEntity({ id: storedEntity.id, timestamp: 1000, pointers: [pointers[0]] })
              )
              ;(mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock).mockResolvedValueOnce([pointers[0]])

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should not treat the missing flag as an ownership change', () => {
              expect(mockProfilesCache.setManyIfNewerOrSameEntity).not.toHaveBeenCalled()
              expect(mockDb.updateProfilesMetadataOfSameDeployment).not.toHaveBeenCalled()
              expect(mockDb.bulkUpsertProfilesIfNewer).not.toHaveBeenCalled()
            })
          })

          describe('and the curated profile of the same deployment needs writing', () => {
            let fetchedProfile: Profile

            beforeEach(() => {
              const storedAvatar = (storedEntity.metadata as Profile).avatars[0]
              storedEntity = {
                ...storedEntity,
                metadata: { avatars: [{ ...storedAvatar, hasClaimedName: true }] }
              }
              fetchedProfile = createTestProfile({
                timestamp: 1000,
                avatars: [
                  createFullAvatar({
                    userId: pointers[0],
                    hasClaimedName: false,
                    avatar: createAvatarInfo({
                      wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                      emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
                    })
                  })
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))
            })

            describe('and lambdas serves another deployment with the same timestamp', () => {
              beforeEach(async () => {
                ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                  createProfileEntity({ id: 'bafkreianotherdeployment', timestamp: 1000, pointers: [pointers[0]] })
                )

                await component.start?.(createStartOptions())
                await jest.advanceTimersByTimeAsync(0)
              })

              it('should write nothing, since neither deployment is known to win the tie', () => {
                expect(mockDb.updateProfilesMetadataOfSameDeployment).not.toHaveBeenCalled()
                expect(mockDb.bulkUpsertProfilesIfNewer).not.toHaveBeenCalled()
                expect(mockProfilesCache.setManyIfNewerOrSameEntity).not.toHaveBeenCalled()
              })
            })

            describe('and the database write fails', () => {
              beforeEach(async () => {
                ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                  createProfileEntity({ id: storedEntity.id, timestamp: 1000, pointers: [pointers[0]] })
                )
                ;(mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock).mockRejectedValueOnce(
                  new Error('db down')
                )

                await component.start?.(createStartOptions())
                await jest.advanceTimersByTimeAsync(0)
              })

              it('should leave the cache untouched', () => {
                expect(mockProfilesCache.setManyIfNewerOrSameEntity).not.toHaveBeenCalled()
              })

              describe('and the next cycle runs with the database back', () => {
                beforeEach(async () => {
                  // The cache still holds the uncurated profile, so the next cycle finds the same change
                  ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
                  ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
                  ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(
                    new Map([[pointers[0], fetchedProfile]])
                  )
                  ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                    createProfileEntity({ id: storedEntity.id, timestamp: 1000, pointers: [pointers[0]] })
                  )
                  ;(mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock).mockResolvedValueOnce([pointers[0]])

                  await jest.advanceTimersByTimeAsync(FIVE_MINUTES_MS + 1000)
                })

                it('should retry the write and publish the curated profile once it is accepted', () => {
                  expect(mockDb.updateProfilesMetadataOfSameDeployment).toHaveBeenCalledTimes(2)
                  expect(mockProfilesCache.setManyIfNewerOrSameEntity).toHaveBeenCalledWith([
                    expect.objectContaining({
                      id: storedEntity.id,
                      metadata: expect.objectContaining({
                        avatars: [expect.objectContaining({ hasClaimedName: false })]
                      })
                    })
                  ])
                })
              })
            })

            describe('and the database row no longer holds that deployment', () => {
              beforeEach(async () => {
                ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                  createProfileEntity({ id: storedEntity.id, timestamp: 1000, pointers: [pointers[0]] })
                )
                ;(mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock).mockResolvedValueOnce([])

                await component.start?.(createStartOptions())
                await jest.advanceTimersByTimeAsync(0)
              })

              it('should not publish the rejected profile to the cache', () => {
                expect(mockProfilesCache.setManyIfNewerOrSameEntity).toHaveBeenCalledWith([])
              })
            })
          })

          describe('and each avatar lost something different', () => {
            beforeEach(async () => {
              const storedAvatar = (storedEntity.metadata as Profile).avatars[0]
              storedEntity = {
                ...storedEntity,
                metadata: {
                  avatars: [
                    { ...storedAvatar, hasClaimedName: false },
                    { ...storedAvatar, hasClaimedName: true }
                  ]
                }
              }
              const fetchedProfile = createTestProfile({
                timestamp: 1000,
                avatars: [
                  // The first avatar lost a wearable, the second one its claimed name
                  { ...storedAvatar, hasClaimedName: false, avatar: { ...storedAvatar.avatar, wearables: [] } },
                  { ...storedAvatar, hasClaimedName: false }
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))
              ;(mockCatalyst.convertLambdasProfileToEntity as jest.Mock).mockReturnValueOnce(
                createProfileEntity({ id: storedEntity.id, timestamp: 1000, pointers: [pointers[0]] })
              )
              ;(mockDb.updateProfilesMetadataOfSameDeployment as jest.Mock).mockResolvedValueOnce([pointers[0]])

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should patch every avatar of the stored deployment', () => {
              expect(mockDb.updateProfilesMetadataOfSameDeployment).toHaveBeenCalledWith([
                expect.objectContaining({
                  metadata: expect.objectContaining({
                    avatars: [
                      expect.objectContaining({ avatar: expect.objectContaining({ wearables: [] }) }),
                      expect.objectContaining({ hasClaimedName: false })
                    ]
                  })
                })
              ])
            })
          })

          describe('and lambdas serves an older deployment than the cached one', () => {
            beforeEach(async () => {
              const fetchedProfile = createTestProfile({
                timestamp: 500,
                avatars: [createFullAvatar({ userId: pointers[0], hasClaimedName: true })]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should not convert or write it', () => {
              expect(mockCatalyst.convertLambdasProfileToEntity).not.toHaveBeenCalled()
              expect(mockDb.updateProfilesMetadataOfSameDeployment).not.toHaveBeenCalled()
              expect(mockDb.bulkUpsertProfilesIfNewer).not.toHaveBeenCalled()
            })
          })

          describe('and fetched profile has no valid snapshot URL', () => {
            let fetchedProfile: Profile

            beforeEach(async () => {
              fetchedProfile = createTestProfile({
                timestamp: 2000,
                avatars: [
                  {
                    ...createFullAvatar({
                      userId: pointers[0],
                      ethAddress: pointers[0]
                    }),
                    avatar: {
                      ...createAvatarInfo({
                        wearables: ['urn:decentraland:matic:collections-v2:0x1:0'],
                        emotes: [{ urn: 'urn:decentraland:matic:collections-v2:0x2:0', slot: 0 }]
                      }),
                      snapshots: { face256: '', body: '' } // No valid snapshot URL
                    }
                  }
                ]
              })
              ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
              ;(mockProfilesCache.getMany as jest.Mock).mockReturnValueOnce(new Map([[pointers[0], storedEntity]]))
              ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValueOnce(new Map([[pointers[0], fetchedProfile]]))

              await component.start?.(createStartOptions())
              await jest.advanceTimersByTimeAsync(0)
            })

            it('should not update the profile in cache or db', () => {
              expect(mockProfilesCache.setManyIfNewer).not.toHaveBeenCalled()
              expect(mockProfilesCache.setManyIfNewerOrSameEntity).not.toHaveBeenCalled()
              expect(mockDb.bulkUpsertProfilesIfNewer).not.toHaveBeenCalled()
              expect(mockDb.updateProfilesMetadataOfSameDeployment).not.toHaveBeenCalled()
            })
          })
        })
      })
    })
  })

  describe('when profile sync is disabled', () => {
    beforeEach(async () => {
      ;(mockConfig.getString as jest.Mock).mockImplementation((key: string) =>
        Promise.resolve(key === 'DISABLE_PROFILE_SYNC' ? 'true' : undefined)
      )
      ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValue(['0x1'])

      component = await createOwnershipValidatorJob({
        logs: mockLogs,
        config: mockConfig,
        catalyst: mockCatalyst,
        profilesCache: mockProfilesCache,
        profileSanitizer,
        db: mockDb,
        metrics: mockMetrics
      })

      await component.start?.(createStartOptions())
      await jest.advanceTimersByTimeAsync(FIVE_MINUTES_MS)
    })

    it('should not read the profiles cache', () => {
      expect(mockProfilesCache.getAllPointers).not.toHaveBeenCalled()
    })
  })

  describe('stop', () => {
    describe('when the validator is stopped after running', () => {
      beforeEach(async () => {
        ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValue([])

        component = await createOwnershipValidatorJob({
          logs: mockLogs,
          config: mockConfig,
          catalyst: mockCatalyst,
          profilesCache: mockProfilesCache,
          profileSanitizer,
          db: mockDb,
          metrics: mockMetrics
        })

        await component.start?.(createStartOptions())
        // Wait for first cycle to run
        await jest.advanceTimersByTimeAsync(0)
      })

      it('should clear the validation interval', async () => {
        await component.stop?.()
        ;(mockProfilesCache.getAllPointers as jest.Mock).mockClear()

        // Advance time to verify no more cycles run
        await jest.advanceTimersByTimeAsync(FIVE_MINUTES_MS)

        expect(mockProfilesCache.getAllPointers).not.toHaveBeenCalled()
      })
    })

    describe('when stop is called before components are ready', () => {
      beforeEach(async () => {
        ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValue([])

        component = await createOwnershipValidatorJob({
          logs: mockLogs,
          config: mockConfig,
          catalyst: mockCatalyst,
          profilesCache: mockProfilesCache,
          profileSanitizer,
          db: mockDb,
          metrics: mockMetrics
        })

        // Start with started() returning false
        const startOptions: IBaseComponent.ComponentStartOptions = {
          started: () => false,
          live: () => true,
          getComponents: () => ({})
        }

        await component.start?.(startOptions)
        // Advance time slightly to let the wait loop start
        await jest.advanceTimersByTimeAsync(50)
        // Stop before components are ready - this should abort the wait loop
        await component.stop?.()
        ;(mockProfilesCache.getAllPointers as jest.Mock).mockClear()

        // Even after time passes, no cycle should run since stop was called
        await jest.advanceTimersByTimeAsync(FIVE_MINUTES_MS)
      })

      it('should not run validation cycle', () => {
        expect(mockProfilesCache.getAllPointers).not.toHaveBeenCalled()
      })
    })
  })

  describe('periodic validation', () => {
    describe('when the validator runs multiple cycles', () => {
      let pointers: string[]

      beforeEach(async () => {
        pointers = ['0x1234567890123456789012345678901234567890']
        ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValue(pointers)
        ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValue(new Map())

        component = await createOwnershipValidatorJob({
          logs: mockLogs,
          config: mockConfig,
          catalyst: mockCatalyst,
          profilesCache: mockProfilesCache,
          profileSanitizer,
          db: mockDb,
          metrics: mockMetrics
        })
      })

      describe('and multiple intervals pass', () => {
        beforeEach(async () => {
          await component.start?.(createStartOptions())
          // Cycle 1 runs immediately, then waits full interval
          // Cycle 2 runs after interval, then waits full interval
          // Need 2 full intervals + buffer for batch delays to get 3 cycles
          await jest.advanceTimersByTimeAsync(FIVE_MINUTES_MS * 2 + 500)
        })

        it('should run validation cycles at each interval', () => {
          expect(mockProfilesCache.getAllPointers).toHaveBeenCalledTimes(3)
        })
      })
    })
  })

  describe('batch processing', () => {
    describe('when validating profiles in batches', () => {
      let pointers: string[]

      beforeEach(async () => {
        pointers = Array.from({ length: 75 }, (_, i) => `0x${i.toString().padStart(40, '0')}`)

        component = await createOwnershipValidatorJob({
          logs: mockLogs,
          config: mockConfig,
          catalyst: mockCatalyst,
          profilesCache: mockProfilesCache,
          profileSanitizer,
          db: mockDb,
          metrics: mockMetrics
        })
      })

      describe('and all profiles are processed', () => {
        beforeEach(async () => {
          ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
          ;(mockCatalyst.getProfiles as jest.Mock).mockResolvedValue(new Map())

          await component.start?.(createStartOptions())
          // Allow batch delays to complete
          await jest.advanceTimersByTimeAsync(200)
        })

        it('should call getProfiles twice (50 + 25)', () => {
          expect(mockCatalyst.getProfiles).toHaveBeenCalledTimes(2)
          expect(mockCatalyst.getProfiles).toHaveBeenNthCalledWith(1, pointers.slice(0, 50))
          expect(mockCatalyst.getProfiles).toHaveBeenNthCalledWith(2, pointers.slice(50, 75))
        })
      })

      describe('and stop is called mid-batch', () => {
        beforeEach(async () => {
          ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)

          let callCount = 0
          ;(mockCatalyst.getProfiles as jest.Mock).mockImplementation(async () => {
            callCount++
            if (callCount === 1) {
              // After first batch, trigger stop (don't await it to avoid deadlock)
              void component.stop?.()
            }
            return new Map()
          })

          await component.start?.(createStartOptions())
          await jest.advanceTimersByTimeAsync(0 + 200)
        })

        it('should have processed some profiles', () => {
          // May have processed 1 or 2 batches depending on timing, but not all batches
          expect(mockCatalyst.getProfiles).toHaveBeenCalled()
        })
      })

      describe('and an error occurs in one batch', () => {
        beforeEach(async () => {
          ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
          ;(mockCatalyst.getProfiles as jest.Mock)
            .mockResolvedValueOnce(new Map())
            .mockRejectedValueOnce(new Error('Batch error'))

          await component.start?.(createStartOptions())
          // Allow batch delays to complete
          await jest.advanceTimersByTimeAsync(200)
        })

        it('should have processed some profiles until error', () => {
          expect(mockCatalyst.getProfiles).toHaveBeenCalledTimes(2)
        })
      })
    })
  })

  describe('timeout handling', () => {
    describe('when catalyst.getProfiles times out', () => {
      beforeEach(async () => {
        const pointers = ['0x1234567890123456789012345678901234567890']
        ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce(pointers)
        ;(mockCatalyst.getProfiles as jest.Mock).mockRejectedValueOnce(new Error('Operation timed out after 30000ms'))

        component = await createOwnershipValidatorJob({
          logs: mockLogs,
          config: mockConfig,
          catalyst: mockCatalyst,
          profilesCache: mockProfilesCache,
          profileSanitizer,
          db: mockDb,
          metrics: mockMetrics
        })

        await component.start?.(createStartOptions())
        await jest.advanceTimersByTimeAsync(0)
      })

      it('should not update any profiles', () => {
        expect(mockProfilesCache.setManyIfNewerOrSameEntity).not.toHaveBeenCalled()
        expect(mockDb.updateProfilesMetadataOfSameDeployment).not.toHaveBeenCalled()
        expect(mockDb.bulkUpsertProfilesIfNewer).not.toHaveBeenCalled()
      })

      it('should continue processing and not crash', async () => {
        // Advance time for next cycle - should not throw
        ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValueOnce([])
        await jest.advanceTimersByTimeAsync(FIVE_MINUTES_MS)
      })
    })
  })

  describe('graceful shutdown', () => {
    describe('when stop is called during a long validation cycle', () => {
      beforeEach(async () => {
        const pointers = Array.from({ length: 200 }, (_, i) => `0x${i.toString().padStart(40, '0')}`)
        ;(mockProfilesCache.getAllPointers as jest.Mock).mockReturnValue(pointers)

        let batchCount = 0
        ;(mockCatalyst.getProfiles as jest.Mock).mockImplementation(async () => {
          batchCount++
          // Stop after second batch (don't await to avoid deadlock)
          if (batchCount === 2) {
            void component.stop?.()
          }
          return new Map()
        })

        component = await createOwnershipValidatorJob({
          logs: mockLogs,
          config: mockConfig,
          catalyst: mockCatalyst,
          profilesCache: mockProfilesCache,
          profileSanitizer,
          db: mockDb,
          metrics: mockMetrics
        })

        await component.start?.(createStartOptions())
        await jest.advanceTimersByTimeAsync(0 + 1000)
      })

      it('should have processed some profiles', () => {
        // Should have stopped around 2 batches due to abort signal, not all 4
        // Exact count may vary by 1 due to async timing
        expect((mockCatalyst.getProfiles as jest.Mock).mock.calls.length).toBeLessThanOrEqual(3)
      })
    })
  })
})
