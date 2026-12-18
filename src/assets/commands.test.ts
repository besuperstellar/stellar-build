import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeFakeAws } from '../../test/support/fake-aws.ts'
import {
  AssetsLockSchema,
  assetsCheckCommand,
  assetsPullCommand,
  assetsPushCommand,
} from '../assets.ts'
import type { CommandContext } from '../command.ts'

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

describe('assets push, check, and pull commands', () => {
  it('pushes authored assets to S3 CAS, verifies them with assets check, and materializes them with zero network calls on cache hit and S3 download on cold cache', async () => {
    const work = await mkdtemp(join(tmpdir(), 'assets-commands-'))
    const authorDir = join(work, 'author')
    const manifestDir = join(authorDir, 'addons/example-kit')
    await mkdir(join(manifestDir, 'cast'), { recursive: true })

    const heroBytes = 'binary-glb-payload-v1'
    const texBytes = 'binary-png-payload-v1'
    const heroSha = sha256Hex(heroBytes)
    const texSha = sha256Hex(texBytes)

    await writeFile(join(manifestDir, 'cast/hero.glb'), heroBytes)
    await writeFile(join(manifestDir, 'cast/tex.png'), texBytes)
    await writeFile(
      join(manifestDir, 'cast/hero.glb.import'),
      '[deps]\nsource_file="res://addons/example-kit/cast/hero.glb"\n',
    )
    await writeFile(
      join(manifestDir, 'assets.lock.json'),
      JSON.stringify(
        {
          store: 's3://example-assets-cas/sha256',
          patterns: ['cast/**/*.glb', 'cast/**/*.png'],
          files: {},
        },
        null,
        2,
      ),
    )

    const aws = await writeFakeAws(join(work, 'fake-aws'), {
      list: JSON.stringify({ Contents: [] }),
    })
    const authorCache = join(work, 'author-cache')
    const authorContext: CommandContext = {
      cwd: authorDir,
      env: {
        ...process.env,
        PATH: `${aws.binFolder}${delimiter}${process.env.PATH ?? ''}`,
        STELLAR_BUILD_CACHE: authorCache,
      },
      homeDirectory: work,
      readStdin: async () => '',
    }

    const dryRun = await assetsPushCommand(['--dry-run'], authorContext)
    expect(dryRun.problems).toEqual([])
    expect(await aws.calls()).toHaveLength(1)

    const pushed = await assetsPushCommand([], authorContext)
    expect(pushed.problems).toEqual([])
    const updatedLock = AssetsLockSchema.parse(
      JSON.parse(await readFile(join(manifestDir, 'assets.lock.json'), 'utf8')),
    )
    expect(updatedLock.files).toEqual({
      'cast/hero.glb': { sha256: heroSha, size: heroBytes.length },
      'cast/tex.png': { sha256: texSha, size: texBytes.length },
    })

    const awsFilled = await writeFakeAws(join(work, 'fake-aws-filled'), {
      list: JSON.stringify({
        Contents: [
          { Key: `sha256/${heroSha.slice(0, 2)}/${heroSha}` },
          { Key: `sha256/${texSha.slice(0, 2)}/${texSha}` },
        ],
      }),
    })
    await mkdir(join(awsFilled.bucketFolder, `sha256/${heroSha.slice(0, 2)}`), { recursive: true })
    await mkdir(join(awsFilled.bucketFolder, `sha256/${texSha.slice(0, 2)}`), { recursive: true })
    await writeFile(
      join(awsFilled.bucketFolder, `sha256/${heroSha.slice(0, 2)}/${heroSha}`),
      heroBytes,
    )
    await writeFile(
      join(awsFilled.bucketFolder, `sha256/${texSha.slice(0, 2)}/${texSha}`),
      texBytes,
    )

    const ciClone = join(work, 'ci-clone')
    await mkdir(join(ciClone, 'addons/example-kit/cast'), { recursive: true })
    await writeFile(
      join(ciClone, 'addons/example-kit/assets.lock.json'),
      await readFile(join(manifestDir, 'assets.lock.json'), 'utf8'),
    )
    await writeFile(
      join(ciClone, 'addons/example-kit/cast/hero.glb.import'),
      '[deps]\nsource_file="res://addons/example-kit/cast/hero.glb"\n',
    )

    const ciContextWarmCache: CommandContext = {
      cwd: ciClone,
      env: {
        ...process.env,
        PATH: `${awsFilled.binFolder}${delimiter}${process.env.PATH ?? ''}`,
        STELLAR_BUILD_CACHE: authorCache,
      },
      homeDirectory: work,
      readStdin: async () => '',
    }

    const checked = await assetsCheckCommand([], ciContextWarmCache)
    expect(checked.problems).toEqual([])

    const callsBeforeWarmPull = (await awsFilled.calls()).length
    const warmPulled = await assetsPullCommand([], ciContextWarmCache)
    expect(warmPulled.problems).toEqual([])
    expect((await awsFilled.calls()).length).toBe(callsBeforeWarmPull)
    expect(await readFile(join(ciClone, 'addons/example-kit/cast/hero.glb'), 'utf8')).toBe(
      heroBytes,
    )

    await rm(join(ciClone, 'addons/example-kit/cast/hero.glb'))
    await rm(join(ciClone, 'addons/example-kit/cast/tex.png'))
    const ciContextColdCache: CommandContext = {
      ...ciContextWarmCache,
      env: {
        ...ciContextWarmCache.env,
        STELLAR_BUILD_CACHE: join(work, 'cold-cache'),
      },
    }
    const coldPulled = await assetsPullCommand([], ciContextColdCache)
    expect(coldPulled.problems).toEqual([])
    expect(await readFile(join(ciClone, 'addons/example-kit/cast/hero.glb'), 'utf8')).toBe(
      heroBytes,
    )
    expect(await readFile(join(ciClone, 'addons/example-kit/cast/tex.png'), 'utf8')).toBe(texBytes)

    await writeFile(
      join(ciClone, 'addons/example-kit/cast/forgotten.png.import'),
      '[deps]\nsource_file="res://addons/example-kit/cast/forgotten.png"\n',
    )
    const failedCheck = await assetsCheckCommand([], ciContextColdCache)
    expect(failedCheck.problems).toEqual([
      "addons/example-kit/assets.lock.json: cast/forgotten.png.import names source_file res://addons/example-kit/cast/forgotten.png, which matches patterns and isn't in assets.lock.json; run stellar-build assets push",
    ])
  })
})
