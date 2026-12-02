import { describe, expect, test } from 'bun:test'

import { getSpecialistReviewAssignment } from '../reviewer-output'

const snapshot_id = `v3:${'a'.repeat(64)}`
const files = ['src/a.ts', 'src/b.ts']

describe('getSpecialistReviewAssignment changed_regions', () => {
  test('parses gate-assigned delta scope for assigned files', () => {
    expect(
      getSpecialistReviewAssignment({
        snapshot_id,
        files,
        changed_regions: [{ path: 'src/a.ts', lines: [[10, 50], [90, 95]] }],
      }),
    ).toEqual({
      snapshotId: snapshot_id,
      files,
      lines: { 'src/a.ts': [[10, 50], [90, 95]] },
    })
  })

  test('without changed_regions every file keeps the whole-file requirement', () => {
    expect(getSpecialistReviewAssignment({ snapshot_id, files })).toEqual({
      snapshotId: snapshot_id,
      files,
    })
  })

  test('malformed delta scope is dropped, keeping the stricter whole-file requirement', () => {
    for (const changed_regions of [
      [{ path: 'src/unassigned.ts', lines: [[1, 2]] }],
      [{ path: 'src/a.ts', lines: [] }],
      [{ path: 'src/a.ts', lines: [[0, 2]] }],
      [{ path: 'src/a.ts', lines: [[5, 2]] }],
      [{ path: 'src/a.ts', lines: [[1.5, 2]] }],
      [{ path: 'src/a.ts', lines: [[1, 2, 3]] }],
      [{ path: 'src/a.ts', lines: [[1, 2]] }, { path: 'src/a.ts', lines: [[3, 4]] }],
      [{ path: 'src/a.ts', lines: Array.from({ length: 65 }, (_u, i) => [i + 1, i + 1]) }],
      'src/a.ts',
      [],
    ]) {
      const assignment = getSpecialistReviewAssignment({ snapshot_id, files, changed_regions })
      expect(assignment).toEqual({ snapshotId: snapshot_id, files })
    }
  })
})
