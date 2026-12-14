import { describe, expect, it } from 'vitest'
import { type PinnedFile, parseLock, type RepoPath, type Sha256, Sha256Schema } from './lock.ts'
import {
  type FetchSelection,
  type InstalledFiles,
  planFetch,
  planUnzipFolder,
  type ZipMember,
} from './plan-fetch.ts'

function sha(character: string): Sha256 {
  return Sha256Schema.parse(character.repeat(64))
}

function lockFiles(entries: Record<string, unknown>[]): PinnedFile[] {
  const parsed = parseLock({ files: entries })
  if (!parsed.ok) throw new Error(parsed.problems.join('\n'))
  return parsed.files
}

function repoPaths(...paths: string[]): Set<RepoPath> {
  const parsed = parseLock({
    files: paths.map((path, index) => ({
      name: `p${index}`,
      url: 'https://example.com/x',
      sha256: sha('0'),
      size: 0,
      path,
    })),
  })
  if (!parsed.ok) throw new Error(parsed.problems.join('\n'))
  return new Set(
    parsed.files.flatMap(file =>
      file.install.kind === 'file' && file.install.path !== null ? [file.install.path] : [],
    ),
  )
}

const everything: FetchSelection = { names: 'all', groups: 'all', host: 'macos-arm64' }
const nothingInstalled: InstalledFiles = {
  files: new Map(),
  folders: new Map(),
  knownMembers: new Map(),
}
const emptyCache = { files: new Set<Sha256>(), unpacked: new Set<Sha256>() }

function names(files: readonly PinnedFile[]): string[] {
  return files.map(file => file.name)
}

describe('planFetch', () => {
  const tool = { name: 'tool', url: 'https://example.com/tool', sha256: sha('a'), size: 3 }
  const toolAt = { ...tool, path: 'bin/tool' }

  it('copies a cached file, downloads a missing one, and leaves a correct one', () => {
    const files = lockFiles([
      { ...toolAt, name: 'cached' },
      { ...toolAt, name: 'missing', sha256: sha('b'), path: 'bin/missing' },
      { ...toolAt, name: 'correct', sha256: sha('c'), path: 'bin/correct' },
    ])
    const installed = { ...nothingInstalled, files: new Map([['bin/correct', sha('c')]]) }
    const plan = planFetch(
      files,
      installed,
      { ...emptyCache, files: new Set([sha('a')]) },
      new Set(),
      everything,
    )
    expect(names(plan.copyFromCache)).toEqual(['cached', 'missing'])
    expect(names(plan.download)).toEqual(['missing'])
    expect(names(plan.unchanged)).toEqual(['correct'])
  })

  it('copies over a wrong file', () => {
    const files = lockFiles([toolAt])
    const installed = { ...nothingInstalled, files: new Map([['bin/tool', sha('f')]]) }
    const plan = planFetch(files, installed, emptyCache, new Set(), everything)
    expect(names(plan.copyFromCache)).toEqual(['tool'])
    expect(names(plan.download)).toEqual(['tool'])
  })

  it('keeps a file without a path in the cache', () => {
    const files = lockFiles([tool, { ...tool, name: 'other', sha256: sha('b') }])
    const plan = planFetch(
      files,
      nothingInstalled,
      { ...emptyCache, files: new Set([sha('a')]) },
      new Set(),
      everything,
    )
    expect(names(plan.unchanged)).toEqual(['tool'])
    expect(names(plan.download)).toEqual(['other'])
    expect(plan.copyFromCache).toEqual([])
  })

  it('lists the cache files of executables without a path, cached or not', () => {
    const files = lockFiles([
      { ...tool, executable: true },
      { ...tool, name: 'missing', sha256: sha('b'), executable: true },
      { ...toolAt, name: 'installed', sha256: sha('c'), executable: true },
      { ...tool, name: 'plain', sha256: sha('d') },
      {
        name: 'member',
        url: 'https://example.com/templates.tpz',
        extract: { member: 'bin/godot', sha256: sha('e') },
        executable: true,
      },
    ])
    const plan = planFetch(
      files,
      nothingInstalled,
      { ...emptyCache, files: new Set([sha('a')]) },
      new Set(),
      everything,
    )
    expect(plan.executableInCache).toEqual([sha('a'), sha('b'), sha('e')])
  })

  it('extracts from a cached archive, reads by range without an archive hash, and reuses a cached member', () => {
    const archive = { url: 'https://example.com/templates.tpz' }
    const files = lockFiles([
      {
        ...archive,
        name: 'from-archive',
        sha256: sha('a'),
        size: 10,
        extract: { member: 'templates/a', sha256: sha('1') },
      },
      { ...archive, name: 'by-range', extract: { member: 'templates/b', sha256: sha('2') } },
      { ...archive, name: 'member-cached', extract: { member: 'templates/c', sha256: sha('3') } },
      {
        ...archive,
        name: 'member-installed',
        path: 'templates/d',
        extract: { member: 'templates/d', sha256: sha('4') },
      },
    ])
    const plan = planFetch(
      files,
      nothingInstalled,
      { ...emptyCache, files: new Set([sha('a'), sha('3'), sha('4')]) },
      new Set(),
      everything,
    )
    expect(names(plan.extractFromCachedArchive)).toEqual(['from-archive'])
    expect(names(plan.readMemberByRange)).toEqual(['by-range'])
    expect(names(plan.unchanged)).toEqual(['member-cached'])
    expect(names(plan.copyFromCache)).toEqual(['member-installed'])
    expect(plan.download).toEqual([])
  })

  it('downloads an archive once for several members', () => {
    const files = lockFiles(
      ['a', 'b'].map((member, index) => ({
        name: member,
        url: 'https://example.com/templates.tpz',
        sha256: sha('a'),
        size: 10,
        extract: { member, sha256: sha(String(index + 1)) },
      })),
    )
    const plan = planFetch(files, nothingInstalled, emptyCache, new Set(), everything)
    expect(names(plan.download)).toEqual(['a'])
    expect(names(plan.extractFromCachedArchive)).toEqual(['a', 'b'])
  })

  it('unpacks an archive that is not unpacked yet, and leaves one that is', () => {
    const unpack = { url: 'https://example.com/jdk.tar.gz', size: 5, unpack: { format: 'tar.gz' } }
    const files = lockFiles([
      { ...unpack, name: 'unpacked', sha256: sha('a') },
      { ...unpack, name: 'cached', sha256: sha('b') },
      { ...unpack, name: 'missing', sha256: sha('c') },
    ])
    const plan = planFetch(
      files,
      nothingInstalled,
      { files: new Set([sha('b')]), unpacked: new Set([sha('a')]) },
      new Set(),
      everything,
    )
    expect(names(plan.unchanged)).toEqual(['unpacked'])
    expect(names(plan.unpackIntoCache)).toEqual(['cached', 'missing'])
    expect(names(plan.download)).toEqual(['missing'])
  })

  it('unpacks an archive again when its single top folder is stripped and it was not', () => {
    const archive = { url: 'https://example.com/jdk.tar.gz', sha256: sha('a'), size: 5 }
    const files = lockFiles([
      { ...archive, name: 'kept', unpack: { format: 'tar.gz' } },
      { ...archive, name: 'stripped', unpack: { format: 'tar.gz', stripSingleTopFolder: true } },
    ])
    const plan = planFetch(
      files,
      nothingInstalled,
      { files: new Set([sha('a')]), unpacked: new Set([sha('a')]) },
      new Set(),
      everything,
    )
    expect(names(plan.unchanged)).toEqual(['kept'])
    expect(names(plan.unpackIntoCache)).toEqual(['stripped'])
  })

  it('selects by name, group, host and all hosts', () => {
    const files = lockFiles([
      { ...tool, name: 'everywhere', sha256: sha('1') },
      { ...tool, name: 'mac', sha256: sha('2'), hosts: ['macos-arm64', 'macos-x86_64'] },
      { ...tool, name: 'linux', sha256: sha('3'), hosts: ['linux-x86_64'] },
      { ...tool, name: 'android', sha256: sha('4'), group: 'android' },
    ])
    const selected = (selection: FetchSelection) =>
      names(planFetch(files, nothingInstalled, emptyCache, new Set(), selection).download)
    const all = 'all' as const
    expect(selected({ names: all, groups: all, host: 'macos-arm64' })).toEqual([
      'everywhere',
      'mac',
      'android',
    ])
    expect(selected({ names: all, groups: all, host: 'linux-x86_64' })).toEqual([
      'everywhere',
      'linux',
      'android',
    ])
    expect(selected({ names: all, groups: all, host: null })).toEqual(['everywhere', 'android'])
    expect(selected({ names: all, groups: all, host: all })).toEqual([
      'everywhere',
      'mac',
      'linux',
      'android',
    ])
    expect(selected({ names: all, groups: new Set(['android']), host: all })).toEqual(['android'])
    expect(selected({ names: new Set(['linux']), groups: all, host: all })).toEqual(['linux'])
    const unknown = planFetch(files, nothingInstalled, emptyCache, new Set(), {
      ...everything,
      names: new Set(['nope', 'mac']),
    })
    expect(unknown.unknownNames).toEqual(['nope'])
  })

  it('keeps a local build, and fetches a local build after its file is gone', () => {
    const files = lockFiles([toolAt, { ...toolAt, name: 'gone', path: 'bin/gone' }])
    const installed = { ...nothingInstalled, files: new Map([['bin/tool', sha('f')]]) }
    const plan = planFetch(
      files,
      installed,
      emptyCache,
      repoPaths('bin/tool', 'bin/gone'),
      everything,
    )
    expect(plan.keptLocal).toEqual(['bin/tool'])
    expect(names(plan.copyFromCache)).toEqual(['gone'])
  })

  it('plans an unzip folder with known members, and defers one with a missing archive', () => {
    const unzip = { url: 'https://example.com/addon.zip', size: 9, unzip: { folder: 'addons/a' } }
    const files = lockFiles([
      { ...unzip, name: 'known', sha256: sha('a'), path: 'addons/a' },
      { ...unzip, name: 'in-place', sha256: sha('b'), path: 'addons/b' },
      { ...unzip, name: 'unknown', sha256: sha('c'), path: 'addons/c' },
    ])
    const members: ZipMember[] = [{ path: 'x.txt', sha256: sha('1') }]
    const installed: InstalledFiles = {
      files: new Map(),
      folders: new Map([['addons/b', new Map([['x.txt', sha('1')]])]]),
      knownMembers: new Map([
        ['known', members],
        ['in-place', members],
      ]),
    }
    const plan = planFetch(
      files,
      installed,
      { ...emptyCache, files: new Set([sha('a')]) },
      new Set(),
      everything,
    )
    expect(plan.unzip.map(({ file, folderPlan }) => [file.name, folderPlan])).toEqual([
      ['known', { write: ['x.txt'], delete: [], kept: [] }],
      ['unknown', null],
    ])
    expect(names(plan.unchanged)).toEqual(['in-place'])
    expect(names(plan.download)).toEqual(['unknown'])
  })
})

describe('planUnzipFolder', () => {
  const members: ZipMember[] = [
    { path: 'same.txt', sha256: sha('1') },
    { path: 'changed.txt', sha256: sha('2') },
    { path: 'missing.txt', sha256: sha('3') },
    { path: 'icon.png', sha256: sha('4') },
    { path: 'local.so', sha256: sha('5') },
  ]

  it('writes changed and missing files, deletes extra ones, and keeps sidecars and local builds', () => {
    const present = new Map([
      ['same.txt', sha('1')],
      ['changed.txt', sha('9')],
      ['extra.txt', sha('8')],
      ['icon.png', sha('4')],
      ['icon.png.import', sha('7')],
      ['same.txt.uid', sha('6')],
      ['orphan.txt.uid', sha('6')],
      ['local.so', sha('e')],
    ])
    expect(planUnzipFolder(members, present, new Set(['local.so']))).toEqual({
      write: ['changed.txt', 'missing.txt'],
      delete: ['extra.txt', 'orphan.txt.uid'],
      kept: ['local.so'],
    })
  })

  it('writes a local build after its file is gone', () => {
    const present = new Map([
      ['same.txt', sha('1')],
      ['changed.txt', sha('2')],
      ['missing.txt', sha('3')],
      ['icon.png', sha('4')],
    ])
    expect(planUnzipFolder(members, present, new Set(['local.so']))).toEqual({
      write: ['local.so'],
      delete: [],
      kept: [],
    })
  })
})
