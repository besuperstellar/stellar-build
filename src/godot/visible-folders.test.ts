import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { godotVisibleFolders } from './visible-folders.ts'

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
