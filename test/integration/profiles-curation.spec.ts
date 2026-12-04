import { Sync } from '../../src/types'
import { test } from '../components'
import { createAvatar, createProfileDbEntity } from '../unit/mocks/data/profiles'

function withClaimedName(profile: Sync.ProfileDbEntity, hasClaimedName: boolean): Sync.ProfileDbEntity {
  return {
    ...profile,
    metadata: { avatars: [createAvatar({ name: 'Brai', hasClaimedName })] }
  }
}

function claimedNameOf(profile: Sync.ProfileDbEntity | null): boolean | undefined {
  return profile?.metadata?.avatars?.[0]?.hasClaimedName
}

test('curated profile writes', async function ({ components }) {
  const pointer = '0xcuratedprofile11111111111111111111111'
  const content = [{ file: 'body.png', hash: 'bafkreibody' }]

  afterEach(async function () {
    await components.extendedDb.deleteProfiles([pointer])
  })

  describe('when a deployment stored in full is curated', function () {
    let stored: Sync.ProfileDbEntity

    beforeEach(async function () {
      const deployed = withClaimedName(
        createProfileDbEntity({ id: 'bafkreistored', pointer, timestamp: 1000, content }),
        true
      )
      stored = { ...deployed, metadata: { ...deployed.metadata, deployedOnly: 'kept' } }
      await components.db.upsertProfileIfNewer(stored)
    })

    describe('and the curated metadata comes from an entity rebuilt without content', function () {
      let updatedPointers: string[]

      beforeEach(async function () {
        updatedPointers = await components.db.updateProfilesMetadataOfSameDeployment([
          withClaimedName({ ...stored, content: [] }, false)
        ])
      })

      it('should replace the avatars and keep the stored content and the rest of the metadata', async function () {
        const row = await components.db.getProfileByPointer(pointer)

        expect(updatedPointers).toEqual([pointer])
        expect(claimedNameOf(row)).toBe(false)
        expect(row?.content).toEqual(content)
        expect(row?.metadata.deployedOnly).toBe('kept')
      })
    })

    describe('and the original deployment is synced again afterwards', function () {
      let resynced: boolean

      beforeEach(async function () {
        await components.db.updateProfilesMetadataOfSameDeployment([withClaimedName(stored, false)])
        // The writer the sync path uses (entity-persister)
        resynced = await components.db.upsertProfileIfNewer(stored)
      })

      it('should keep the curation', async function () {
        expect(resynced).toBe(false)
        expect(claimedNameOf(await components.db.getProfileByPointer(pointer))).toBe(false)
      })
    })

    describe('and the curation names another deployment with the same timestamp', function () {
      let updatedPointers: string[]

      beforeEach(async function () {
        updatedPointers = await components.db.updateProfilesMetadataOfSameDeployment([
          withClaimedName({ ...stored, id: 'bafkreianotherdeployment' }, false)
        ])
      })

      it('should leave the stored deployment untouched', async function () {
        const row = await components.db.getProfileByPointer(pointer)

        expect(updatedPointers).toEqual([])
        expect(row?.id).toBe('bafkreistored')
        expect(claimedNameOf(row)).toBe(true)
      })
    })

    describe('and the curation is of an older deployment', function () {
      let updatedPointers: string[]

      beforeEach(async function () {
        updatedPointers = await components.db.updateProfilesMetadataOfSameDeployment([
          withClaimedName({ ...stored, id: 'bafkreiolder', timestamp: 500 }, false)
        ])
      })

      it('should leave the stored deployment untouched', async function () {
        expect(updatedPointers).toEqual([])
        expect(claimedNameOf(await components.db.getProfileByPointer(pointer))).toBe(true)
      })
    })
  })

  describe('when the curated deployment has no stored row', function () {
    let updatedPointers: string[]

    beforeEach(async function () {
      updatedPointers = await components.db.updateProfilesMetadataOfSameDeployment([
        withClaimedName(createProfileDbEntity({ id: 'bafkreifresh', pointer, timestamp: 1000 }), false)
      ])
    })

    it('should not insert one', async function () {
      expect(updatedPointers).toEqual([])
      expect(await components.db.getProfileByPointer(pointer)).toBeNull()
    })
  })

  describe('when there is nothing to write', function () {
    it('should return no pointers', async function () {
      expect(await components.db.updateProfilesMetadataOfSameDeployment([])).toEqual([])
    })
  })

  describe('when a stored profile is read back', function () {
    beforeEach(async function () {
      await components.db.upsertProfileIfNewer(createProfileDbEntity({ pointer, timestamp: 1781704321683 }))
    })

    it('should return its timestamps as numbers, as Catalyst and lambdas do', async function () {
      const [single, [many]] = await Promise.all([
        components.db.getProfileByPointer(pointer),
        components.db.getProfilesByPointers([pointer])
      ])

      expect(single?.timestamp).toBe(1781704321683)
      expect(many.timestamp).toBe(1781704321683)
      expect(typeof many.localTimestamp).toBe('number')
    })
  })
})
