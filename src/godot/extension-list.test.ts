import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { extensionListText, visibleGdextensions, writeExtensionList } from './extension-list.ts'

async function write(path: string, text = ''): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, text)
}

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'extension-list-'))
  await write(join(root, 'project.godot'))
  return root
}

describe('visibleGdextensions', () => {
  it("lists the extensions Godot's scan finds, sorted", async () => {
    const root = await project()
    await write(join(root, 'addons/typescript/typescript.gdextension'))
    await write(join(root, 'addons/example/example.gdextension'))
    await write(join(root, 'sandbox/.gdignore'))
    await write(join(root, 'sandbox/probe.gdextension'))
    await write(join(root, '.hidden/hidden.gdextension'))
    await write(join(root, 'workspace/checkout/project.godot'))
    await write(join(root, 'workspace/checkout/addons/other.gdextension'))
    expect(await visibleGdextensions(root)).toEqual([
      'res://addons/example/example.gdextension',
      'res://addons/typescript/typescript.gdextension',
    ])
  })
})

describe('extensionListText', () => {
  it('is what Godot writes', () => {
    expect(
      extensionListText([
        'res://addons/typescript/typescript.gdextension',
        'res://addons/example/example.gdextension',
      ]),
    ).toBe(
      'res://addons/example/example.gdextension\n' +
        'res://addons/typescript/typescript.gdextension\n',
    )
    expect(extensionListText([])).toBeNull()
  })
})

describe('writeExtensionList', () => {
  it('replaces the list, and removes it without extensions', async () => {
    const root = await project()
    const listPath = join(root, '.godot/extension_list.cfg')
    await write(listPath, 'res://gone/gone.gdextension\n')
    await write(join(root, 'addons/typescript/typescript.gdextension'))
    await writeExtensionList(root)
    expect(await readFile(listPath, 'utf8')).toBe(
      'res://addons/typescript/typescript.gdextension\n',
    )
    await rm(join(root, 'addons/typescript/typescript.gdextension'))
    await writeExtensionList(root)
    await expect(readFile(listPath)).rejects.toThrow('ENOENT')
  })
})
