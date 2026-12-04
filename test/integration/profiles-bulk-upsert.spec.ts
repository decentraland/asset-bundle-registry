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

test('profiles bulk upserts', async function ({ components }) {
  const pointer = '0xbulkupsert1111111111111111111111111111'

  afterEach(async function () {
    await components.extendedDb.deleteProfiles([pointer])
  })

  describe('when a stored profile is curated without a new deployment', function () {
    let stored: Sync.ProfileDbEntity

    beforeEach(async function () {
      stored = withClaimedName(createProfileDbEntity({ id: 'bafkreistored', pointer, timestamp: 1000 }), true)
      await components.db.upsertProfileIfNewer(stored)
    })

    describe('and it is written with bulkUpsertProfilesIfNotOlder', function () {
      let updatedPointers: string[]

      beforeEach(async function () {
        updatedPointers = await components.db.bulkUpsertProfilesIfNotOlder([withClaimedName(stored, false)])
      })

      it('should replace the row of the same deployment', async function () {
        expect(updatedPointers).toEqual([pointer])
        expect(claimedNameOf(await components.db.getProfileByPointer(pointer))).toBe(false)
      })
    })

    describe('and it is written with bulkUpsertProfilesIfNewer', function () {
      let updatedPointers: string[]

      beforeEach(async function () {
        updatedPointers = await components.db.bulkUpsertProfilesIfNewer([withClaimedName(stored, false)])
      })

      it('should keep the stored row, so a re-synced deployment cannot undo a curation', async function () {
        expect(updatedPointers).toEqual([])
        expect(claimedNameOf(await components.db.getProfileByPointer(pointer))).toBe(true)
      })
    })
  })

  describe('when the curated profile is older than the stored one', function () {
    let updatedPointers: string[]

    beforeEach(async function () {
      await components.db.upsertProfileIfNewer(
        withClaimedName(createProfileDbEntity({ id: 'bafkreinewer', pointer, timestamp: 2000 }), true)
      )
      updatedPointers = await components.db.bulkUpsertProfilesIfNotOlder([
        withClaimedName(createProfileDbEntity({ id: 'bafkreiolder', pointer, timestamp: 1000 }), false)
      ])
    })

    it('should keep the newer deployment', async function () {
      const row = await components.db.getProfileByPointer(pointer)

      expect(updatedPointers).toEqual([])
      expect(row?.id).toBe('bafkreinewer')
      expect(claimedNameOf(row)).toBe(true)
    })
  })

  describe('when the curated profile has no stored row yet', function () {
    let updatedPointers: string[]

    beforeEach(async function () {
      updatedPointers = await components.db.bulkUpsertProfilesIfNotOlder([
        withClaimedName(createProfileDbEntity({ id: 'bafkreifresh', pointer, timestamp: 1000 }), false)
      ])
    })

    it('should insert it', async function () {
      expect(updatedPointers).toEqual([pointer])
      expect((await components.db.getProfileByPointer(pointer))?.id).toBe('bafkreifresh')
    })
  })

  describe('when there is nothing to write', function () {
    it('should return no pointers', async function () {
      expect(await components.db.bulkUpsertProfilesIfNotOlder([])).toEqual([])
    })
  })
})
