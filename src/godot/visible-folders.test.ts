import { mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  type GatheredSubfolder,
  godotVisibleFolders,
  planSubfolders,
  type ScannedFolder,
} from './visible-folders.ts'

async function visible(root: string): Promise<string[]> {
  const found: string[] = []
  for await (const folder of godotVisibleFolders(root)) found.push(relative(root, folder) || '.')
  return found
}

describe('godotVisibleFolders', () => {
  it('skips dot-folders and folders holding a .gdignore, and stops at node_modules', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visible-'))
    for (const made of [
      'scripts/deep',
      'sandbox/inside',
      '.hidden/inside',
      'node_modules/pkg/lib',
      'packages/a/node_modules/b',
    ]) {
      await mkdir(join(root, made), { recursive: true })
    }
    await writeFile(join(root, 'sandbox/.gdignore'), '')
    expect(await visible(root)).toEqual([
      '.',
      'node_modules',
      'packages',
      'packages/a',
      'packages/a/node_modules',
      'scripts',
      'scripts/deep',
    ])
  })

  it('skips a folder holding its own project.godot', async () => {
    const root = await mkdtemp(join(tmpdir(), 'visible-'))
    await writeFile(join(root, 'project.godot'), '')
    for (const made of ['addons/engine', 'checkout/addons/engine']) {
      await mkdir(join(root, made), { recursive: true })
    }
    await writeFile(join(root, 'checkout/project.godot'), '')
    expect(await visible(root)).toEqual(['.', 'addons', 'addons/engine'])
  })
})

describe('godotVisibleFolders with symlinks', () => {
  async function linkedProject(): Promise<{ root: string; outside: string }> {
    const work = await mkdtemp(join(tmpdir(), 'visible-links-'))
    const root = join(work, 'project')
    const outside = join(work, 'outside')
    await mkdir(join(root, 'addons'), { recursive: true })
    await mkdir(join(outside, 'addon/bin'), { recursive: true })
    return { root, outside }
  }

  it("enters a symlinked folder outside the root, under the link's path", async () => {
    const { root, outside } = await linkedProject()
    await symlink(join(outside, 'addon'), join(root, 'addons/linked'))
    expect(await visible(root)).toEqual(['.', 'addons', 'addons/linked', 'addons/linked/bin'])
  })

  it('skips a link to a folder holding .gdignore or project.godot', async () => {
    const { root, outside } = await linkedProject()
    await mkdir(join(outside, 'ignored'))
    await writeFile(join(outside, 'ignored/.gdignore'), '')
    await mkdir(join(outside, 'other-project'))
    await writeFile(join(outside, 'other-project/project.godot'), '')
    await symlink(join(outside, 'ignored'), join(root, 'addons/ignored'))
    await symlink(join(outside, 'other-project'), join(root, 'addons/other-project'))
    expect(await visible(root)).toEqual(['.', 'addons'])
  })

  it('enters a loop of links once', async () => {
    const { root } = await linkedProject()
    await mkdir(join(root, 'a'))
    await symlink('..', join(root, 'a/loop'))
    await symlink('..', join(root, 'addons/up'))
    expect(await visible(root)).toEqual(['.', 'a', 'addons'])
  })

  it('ends a loop when the root itself is reached through a link', async () => {
    const { root } = await linkedProject()
    await mkdir(join(root, 'a'))
    await symlink('..', join(root, 'a/loop'))
    const viaLink = join(dirname(root), 'via-link')
    await symlink(root, viaLink)
    expect(await visible(viaLink)).toEqual(['.', 'a', 'addons'])
  })

  it('enters two links to one folder, as Godot scans both paths', async () => {
    const { root, outside } = await linkedProject()
    await symlink(join(outside, 'addon'), join(root, 'addons/first'))
    await symlink(join(outside, 'addon'), join(root, 'addons/second'))
    expect(await visible(root)).toEqual([
      '.',
      'addons',
      'addons/first',
      'addons/first/bin',
      'addons/second',
      'addons/second/bin',
    ])
  })

  it('ignores a broken link and a link to a file, and stops at a node_modules link', async () => {
    const { root, outside } = await linkedProject()
    await writeFile(join(outside, 'file.txt'), '')
    await mkdir(join(outside, 'packages/pkg'), { recursive: true })
    await symlink(join(outside, 'missing'), join(root, 'addons/broken'))
    await symlink(join(outside, 'file.txt'), join(root, 'addons/file-link'))
    await symlink(join(outside, 'packages'), join(root, 'node_modules'))
    expect(await visible(root)).toEqual(['.', 'addons', 'node_modules'])
  })
})

describe('planSubfolders', () => {
  const parent: ScannedFolder = {
    path: '/project/addons',
    realPath: '/real/addons',
    realChain: new Set(['/real', '/real/addons']),
  }
  const subfolder = (name: string, realPath: string, markers: Partial<GatheredSubfolder> = {}) => ({
    name,
    realPath,
    holdsGdignore: false,
    holdsProjectGodot: false,
    ...markers,
  })

  it('drops marked subfolders and links back up the chain, and orders the rest by name', () => {
    const planned = planSubfolders(parent, [
      subfolder('zeta', '/elsewhere/zeta'),
      subfolder('ignored', '/real/addons/ignored', { holdsGdignore: true }),
      subfolder('nested', '/real/addons/nested', { holdsProjectGodot: true }),
      subfolder('up', '/real'),
      subfolder('self', '/real/addons'),
      subfolder('alpha', '/real/addons/alpha'),
    ])
    expect(planned.map(folder => folder.path)).toEqual([
      '/project/addons/alpha',
      '/project/addons/zeta',
    ])
  })

  it("gives each child its parent's chain plus its own real path", () => {
    const [child] = planSubfolders(parent, [subfolder('linked', '/elsewhere/linked')])
    expect(child?.realPath).toBe('/elsewhere/linked')
    expect([...(child?.realChain ?? [])]).toEqual(['/real', '/real/addons', '/elsewhere/linked'])
  })
})
