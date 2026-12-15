import { describe, expect, it } from 'vitest'
import { compareVersions } from './versions.ts'

describe('compareVersions', () => {
  it('compares numeric parts as numbers, so 2.4 comes before 2.38', () => {
    expect(compareVersions('2.4', '2.38')).toBeLessThan(0)
    expect(compareVersions('13.0', '12.6')).toBeGreaterThan(0)
  })

  it('counts a missing numeric part as 0, so 12 equals 12.0', () => {
    expect(compareVersions('12', '12.0')).toBe(0)
    expect(compareVersions('12.0.0', '12')).toBe(0)
  })

  it('puts a release before its suffixed version, and sorts build-tools folders', () => {
    expect(compareVersions('35.0.0', '35.0.0-rc1')).toBeLessThan(0)
    expect(['34.0.0', '35.0.0', '9.0.0'].toSorted(compareVersions)).toEqual([
      '9.0.0',
      '34.0.0',
      '35.0.0',
    ])
  })
})
