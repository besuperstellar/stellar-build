import { mkdtemp, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeFakeGodot } from '../../test/support/fake-godot.ts'
import { type GodotProcessResult, type GodotRun, godotRunProblems, runGodotProcess } from './run.ts'

const RUN: GodotRun = {
  projectRoot: '/project',
  args: [],
  expectedLines: ['[fixture] ok'],
  timeoutSeconds: 30,
}

function result(overrides: Partial<GodotProcessResult>): GodotProcessResult {
  return { exitCode: 0, signal: null, lines: ['[fixture] ok'], timedOut: false, ...overrides }
}

describe('godotRunProblems', () => {
  it('passes a run that exits 0 and prints every expected line', () => {
    expect(godotRunProblems(result({ lines: ['Godot Engine', '[fixture] ok  '] }), RUN)).toEqual([])
  })

  it('names a non-zero exit', () => {
    expect(godotRunProblems(result({ exitCode: 134 }), RUN)).toEqual(['Godot exited 134'])
  })

  it('names a signal', () => {
    expect(godotRunProblems(result({ exitCode: null, signal: 'SIGABRT' }), RUN)).toEqual([
      'Godot was ended by SIGABRT',
    ])
  })

  it('names each missing line', () => {
    const run = { ...RUN, expectedLines: ['[fixture] ok', '[fixture] done'] }
    expect(godotRunProblems(result({ lines: ['[fixture] ok then more'] }), run)).toEqual([
      'Godot printed no "[fixture] ok" line',
      'Godot printed no "[fixture] done" line',
    ])
  })

  it('names the timeout', () => {
    const timedOut = result({ exitCode: null, signal: 'SIGKILL', lines: [], timedOut: true })
    expect(godotRunProblems(timedOut, RUN)).toEqual([
      'Godot ran longer than 30 seconds, and was stopped',
      'Godot printed no "[fixture] ok" line',
    ])
  })
})

describe('runGodotProcess', () => {
  it('runs Godot headless in the project, collecting both outputs', async () => {
    const work = await mkdtemp(join(tmpdir(), 'run-'))
    const godot = join(work, 'godot')
    await writeFakeGodot(godot, '4.7.2.stable', 'echo "args: $*"; echo "warning" >&2; exit 3')
    const ran = await runGodotProcess(godot, { ...RUN, projectRoot: work, args: ['--import'] })
    expect(ran).toEqual({
      exitCode: 3,
      signal: null,
      lines: expect.arrayContaining([`args: --headless --path ${work} --import`, 'warning']),
      timedOut: false,
    })
  })

  it('runs Godot without a project in the working folder, with no --path', async () => {
    const work = await mkdtemp(join(tmpdir(), 'run-'))
    const godot = join(work, 'godot')
    await writeFakeGodot(godot, '4.7.2.stable', 'echo "args: $*"; echo "folder: $(pwd -P)"')
    const folder = await mkdtemp(join(tmpdir(), 'run-folder-'))
    const ran = await runGodotProcess(godot, {
      ...RUN,
      projectRoot: null,
      workingFolder: folder,
      args: ['--dump-extension-api'],
    })
    expect(ran.lines).toEqual([
      'args: --headless --dump-extension-api',
      `folder: ${await realpath(folder)}`,
    ])
  })

  it('stops Godot after the timeout', async () => {
    const work = await mkdtemp(join(tmpdir(), 'run-'))
    const godot = join(work, 'godot')
    await writeFakeGodot(godot, '4.7.2.stable', 'exec sleep 30')
    const ran = await runGodotProcess(godot, { ...RUN, projectRoot: work, timeoutSeconds: 0.2 })
    expect(ran).toMatchObject({ timedOut: true, signal: 'SIGKILL' })
  })
})
