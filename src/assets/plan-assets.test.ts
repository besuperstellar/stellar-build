import { describe, expect, it } from 'vitest'
import {
  type AssetsLock,
  knownAssetManifestFolders,
  matchesGlobPatterns,
  planAssetsCheck,
  planAssetsPush,
  planAssetsVivification,
  sourceFileFromImportText,
} from '../assets.ts'
import { Sha256Schema } from '../pinned-files/lock.ts'

const HASH_A = Sha256Schema.parse('a'.repeat(64))
const HASH_B = Sha256Schema.parse('b'.repeat(64))
const HASH_C = Sha256Schema.parse('c'.repeat(64))
const HASH_LOCAL = Sha256Schema.parse('d'.repeat(64))

describe('patterns and .import sidecars', () => {
  it('matches standard and directory globs and parses [deps] source_file', () => {
    const patterns = ['**/*.glb', 'cast/**/*.png', '!**/__fixtures__/']
    expect(matchesGlobPatterns('hero.glb', patterns)).toBe(true)
    expect(matchesGlobPatterns('kit/cast/hero.glb', patterns)).toBe(true)
    expect(matchesGlobPatterns('cast/stage/hand.png', patterns)).toBe(true)
    expect(matchesGlobPatterns('other/hand.png', patterns)).toBe(false)
    expect(matchesGlobPatterns('cast/__fixtures__/hand.png', patterns)).toBe(false)

    const importText = [
      '[remap]',
      'importer="texture"',
      '',
      '[deps]',
      '',
      'source_file="res://addons/example-kit/cast/hand.png"',
      'dest_files=["res://.godot/imported/hand.png-123.ctex"]',
    ].join('\n')
    expect(sourceFileFromImportText(importText)).toBe('res://addons/example-kit/cast/hand.png')
  })
})

describe('knownAssetManifestFolders and planAssetsVivification', () => {
  it('discovers only known roots (resolved addon folders, authored folders, and root) without entering node_modules', () => {
    const roots = knownAssetManifestFolders({
      resolvedAddonFolders: ['addons/example-audio', 'addons/example-kit'],
      authoredFolders: new Set(['addons/example-kit', 'addons/local-art']),
      linkedFolders: new Set(['addons/example-audio']),
    })
    expect(roots).toEqual([
      { folder: '', isAuthored: true },
      { folder: 'addons/example-audio', isAuthored: true },
      { folder: 'addons/example-kit', isAuthored: true },
      { folder: 'addons/local-art', isAuthored: true },
    ])
  })

  it('deduplicates identical SHA-256 blobs across manifests and plans zero network downloads when hashes exist in cache', () => {
    const kitLock: AssetsLock = {
      store: 's3://example-assets-cas/sha256',
      patterns: ['**/*.glb', '**/*.png'],
      files: {
        'cast/hero.glb': { sha256: HASH_A, size: 1024 },
        'cast/shared.png': { sha256: HASH_B, size: 512 },
      },
    }
    const rootLock: AssetsLock = {
      store: 's3://example-assets-cas/sha256',
      patterns: ['art/**/*.png'],
      files: {
        'art/shared-copy.png': { sha256: HASH_B, size: 512 },
        'art/cached.png': { sha256: HASH_C, size: 256 },
      },
    }

    // HASH_C is already in `~/.cache/stellar-build/files/`; HASH_B is needed by two manifests.
    const plan = planAssetsVivification({
      manifests: [
        { folder: 'addons/example-kit', isAuthored: false, lock: kitLock },
        { folder: '', isAuthored: true, lock: rootLock },
      ],
      cachedHashes: new Set([HASH_C]),
      diskHashes: new Map(),
      previousState: null,
    })

    expect(plan.problems).toEqual([])
    expect(plan.downloads).toEqual([
      { sha256: HASH_A, size: 1024, store: 's3://example-assets-cas/sha256' },
      { sha256: HASH_B, size: 512, store: 's3://example-assets-cas/sha256' },
    ])
    expect(plan.actions).toEqual([
      {
        kind: 'copy-from-cache',
        repoPath: 'addons/example-kit/cast/hero.glb',
        sha256: HASH_A,
        size: 1024,
      },
      {
        kind: 'copy-from-cache',
        repoPath: 'addons/example-kit/cast/shared.png',
        sha256: HASH_B,
        size: 512,
      },
      { kind: 'copy-from-cache', repoPath: 'art/cached.png', sha256: HASH_C, size: 256 },
      { kind: 'copy-from-cache', repoPath: 'art/shared-copy.png', sha256: HASH_B, size: 512 },
    ])

    // When all hashes are already cached, zero downloads are scheduled.
    const allCachedPlan = planAssetsVivification({
      manifests: [
        { folder: 'addons/example-kit', isAuthored: false, lock: kitLock },
        { folder: '', isAuthored: true, lock: rootLock },
      ],
      cachedHashes: new Set([HASH_A, HASH_B, HASH_C]),
      diskHashes: new Map(),
      previousState: null,
    })
    expect(allCachedPlan.downloads).toEqual([])
  })

  it('preserves locally modified authored files while cleanly swapping unmodified files across jj revision switches', () => {
    const revBLock: AssetsLock = {
      store: 's3://example-assets-cas/sha256',
      patterns: ['cast/**/*.glb', 'cast/**/*.png'],
      files: {
        // Switched from HASH_A on rev A to HASH_B on rev B, unmodified on disk (still HASH_A).
        'cast/hero.glb': { sha256: HASH_B, size: 2048 },
        // Locally edited by the author (HASH_LOCAL !== state HASH_A and !== locked HASH_A).
        'cast/edited.png': { sha256: HASH_A, size: 512 },
      },
    }

    const plan = planAssetsVivification({
      manifests: [{ folder: 'addons/example-kit', isAuthored: true, lock: revBLock }],
      cachedHashes: new Set([HASH_A, HASH_B, HASH_C]),
      diskHashes: new Map([
        ['addons/example-kit/cast/hero.glb', HASH_A],
        ['addons/example-kit/cast/edited.png', HASH_LOCAL],
        ['addons/example-kit/cast/removed-on-rev-b.png', HASH_C],
      ]),
      previousState: {
        files: {
          'addons/example-kit/cast/hero.glb': HASH_A,
          'addons/example-kit/cast/edited.png': HASH_A,
          'addons/example-kit/cast/removed-on-rev-b.png': HASH_C,
        },
      },
    })

    expect(plan.problems).toEqual([])
    expect(plan.preservedLocalPaths).toEqual(['addons/example-kit/cast/edited.png'])
    expect(plan.actions).toEqual([
      {
        kind: 'copy-from-cache',
        repoPath: 'addons/example-kit/cast/hero.glb',
        sha256: HASH_B,
        size: 2048,
      },
      {
        kind: 'remove-stale',
        repoPath: 'addons/example-kit/cast/removed-on-rev-b.png',
      },
    ])
    expect(plan.nextState).toEqual({
      files: {
        'addons/example-kit/cast/edited.png': HASH_A,
        'addons/example-kit/cast/hero.glb': HASH_B,
      },
    })
  })
})

describe('planAssetsPush and planAssetsCheck', () => {
  it('identifies new CAS uploads and writes updated assets.lock.json', () => {
    const lock: AssetsLock = {
      store: 's3://example-assets-cas/sha256',
      patterns: ['cast/**/*.glb', 'cast/**/*.png'],
      files: {
        'cast/existing.png': { sha256: HASH_A, size: 100 },
      },
    }
    const pushPlan = planAssetsPush({
      lock,
      manifestFolder: 'addons/example-kit',
      matchedFiles: new Map([
        ['cast/existing.png', { sha256: HASH_A, size: 100 }],
        ['cast/new-model.glb', { sha256: HASH_B, size: 4096 }],
      ]),
      importSources: new Map([
        ['cast/existing.png.import', 'res://addons/example-kit/cast/existing.png'],
        ['cast/new-model.glb.import', 'res://addons/example-kit/cast/new-model.glb'],
      ]),
      existingCasHashes: new Set([HASH_A]),
    })

    expect(pushPlan.problems).toEqual([])
    expect(pushPlan.unchangedHashes).toEqual([HASH_A])
    expect(pushPlan.uploads).toEqual([
      {
        sha256: HASH_B,
        size: 4096,
        bucket: 'example-assets-cas',
        key: `sha256/${HASH_B.slice(0, 2)}/${HASH_B}`,
        sourceRelPath: 'cast/new-model.glb',
      },
    ])
    expect(pushPlan.nextLock.files).toEqual({
      'cast/existing.png': { sha256: HASH_A, size: 100 },
      'cast/new-model.glb': { sha256: HASH_B, size: 4096 },
    })
  })

  it('catches untracked binaries, forgotten .import sidecars, modified files, and hashes missing from CAS in planAssetsCheck', () => {
    const lock: AssetsLock = {
      store: 's3://example-assets-cas/sha256',
      patterns: ['cast/**/*.glb', 'cast/**/*.png'],
      files: {
        'cast/unpushed.glb': { sha256: HASH_A, size: 1000 },
      },
    }
    const check = planAssetsCheck({
      lock,
      manifestFolder: 'addons/example-kit',
      matchedFiles: new Map([
        ['cast/unpushed.glb', { sha256: HASH_B, size: 1000 }],
        ['cast/untracked.png', { sha256: HASH_C, size: 200 }],
      ]),
      importSources: new Map([
        ['cast/forgotten-in-ci.png.import', 'res://addons/example-kit/cast/forgotten-in-ci.png'],
      ]),
      existingCasHashes: new Set(),
    })

    expect(check.problems).toEqual([
      `cast/unpushed.glb on disk (1000 bytes, ${HASH_B}) differs from assets.lock.json (1000 bytes, ${HASH_A}); run stellar-build assets push`,
      "cast/untracked.png matches patterns in assets.lock.json and isn't locked; run stellar-build assets push",
      "cast/forgotten-in-ci.png.import names source_file res://addons/example-kit/cast/forgotten-in-ci.png, which matches patterns and isn't in assets.lock.json; run stellar-build assets push",
      `cast/unpushed.glb (${HASH_A}) is missing from CAS at s3://example-assets-cas/sha256/${HASH_A.slice(0, 2)}/${HASH_A}; run stellar-build assets push`,
    ])
  })
})
