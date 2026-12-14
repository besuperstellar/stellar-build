import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type FakeAws, writeFakeAws } from '../../test/support/fake-aws.ts'
import { startServer, type TestServer } from '../../test/support/http-server.ts'
import type { CommandContext } from '../command.ts'
import { publishCommand } from './commands.ts'

let server: TestServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

type Scratch = { work: string; aws: FakeAws; context: CommandContext; origin: string }

async function scratch(responses: Record<string, string>): Promise<Scratch> {
  const work = await mkdtemp(join(tmpdir(), 'publish-'))
  const aws = await writeFakeAws(join(work, 'aws'), responses)
  server = await startServer(async (request, response) => {
    try {
      const bytes = await readFile(join(aws.bucketFolder, decodeURIComponent(request.url ?? '')))
      response.writeHead(200, { 'Content-Length': bytes.length })
      response.end(bytes)
    } catch {
      response.writeHead(403)
      response.end()
    }
  })
  await mkdir(join(work, 'dist'))
  await writeFile(join(work, 'dist/example.zip'), 'zip bytes')
  await writeFile(join(work, 'dist/SHA256SUMS'), `${sha256('zip bytes')}  example.zip\n`)
  return {
    work,
    aws,
    origin: server.origin,
    context: {
      cwd: work,
      env: { PATH: [aws.binFolder, '/usr/bin', '/bin'].join(delimiter) },
      homeDirectory: work,
      readStdin: async () => '',
    },
  }
}

const FILES = ['dist/example.zip', 'dist/SHA256SUMS']

describe('publishCommand', () => {
  it('uploads to a named bucket after a null listing, then checks the public bytes', async () => {
    const { aws, context, origin } = await scratch({ list: 'null\n' })
    const result = await publishCommand(
      ['--bucket', 'assets', '--origin', origin, '--prefix', 'example/v1/', ...FILES],
      context,
    )
    expect(result.problems).toEqual([])
    expect(await readFile(join(aws.bucketFolder, 'example/v1/example.zip'), 'utf8')).toBe(
      'zip bytes',
    )
    const calls = await aws.calls()
    expect(calls[0]).toBe(
      's3api list-objects-v2 --bucket assets --prefix example/v1/ --no-paginate --output json',
    )
    expect(calls.slice(1)).toEqual([
      `s3 cp ${join(context.cwd, 'dist/example.zip')} s3://assets/example/v1/example.zip --cache-control max-age=31536000, immutable --content-type application/zip --only-show-errors`,
      `s3 cp ${join(context.cwd, 'dist/SHA256SUMS')} s3://assets/example/v1/SHA256SUMS --cache-control max-age=31536000, immutable --content-type text/plain; charset=utf-8 --only-show-errors`,
    ])
    expect(server?.requests.map(request => request.url)).toEqual([
      '/example/v1/example.zip',
      '/example/v1/SHA256SUMS',
    ])
    expect(result.output).toContain(`checked ${origin}/example/v1/example.zip`)
  })

  it("finds the bucket in a stack's outputs, and reads every page of the listing", async () => {
    const { aws, context, origin } = await scratch({
      stack: JSON.stringify({
        Stacks: [
          {
            StackName: 'ExampleAssets',
            Outputs: [
              { OutputKey: 'BucketName', OutputValue: 'assets-bucket' },
              { OutputKey: 'Domain', OutputValue: 'placeholder' },
            ],
          },
        ],
      }),
      list: JSON.stringify({
        Contents: [{ Key: 'example/v1/other.zip', Size: 1 }],
        IsTruncated: true,
        NextContinuationToken: 'page2',
      }),
      'list-page2': JSON.stringify({
        Contents: [{ Key: 'example/v1/example.zip', Size: 9 }],
        IsTruncated: false,
      }),
    })
    await mkdir(join(aws.bucketFolder, 'example/v1'), { recursive: true })
    await writeFile(join(aws.bucketFolder, 'example/v1/example.zip'), 'zip bytes')
    const stackJson = await readFile(join(context.cwd, 'aws/responses/stack.json'), 'utf8')
    await writeFile(
      join(context.cwd, 'aws/responses/stack.json'),
      stackJson.replace('placeholder', origin),
    )
    const result = await publishCommand(
      [
        '--cfn-stack',
        'ExampleAssets',
        '--bucket-output',
        'BucketName',
        '--origin-output',
        'Domain',
        '--prefix',
        'example/v1',
        '--profile',
        'dev',
        '--dry-run',
        ...FILES,
      ],
      context,
    )
    expect(result).toEqual({
      problems: [],
      output: [
        `s3://assets-bucket/, served at ${origin}`,
        '  unchanged  example/v1/example.zip',
        `  upload     example/v1/SHA256SUMS  (${join(context.cwd, 'dist/SHA256SUMS')}, text/plain; charset=utf-8)`,
        '--dry-run: uploading nothing',
      ],
      usageError: false,
    })
    expect(await aws.calls()).toEqual([
      'cloudformation describe-stacks --stack-name ExampleAssets --output json --profile dev',
      's3api list-objects-v2 --bucket assets-bucket --prefix example/v1/ --no-paginate --output json --profile dev',
      's3api list-objects-v2 --bucket assets-bucket --prefix example/v1/ --no-paginate --output json --continuation-token page2 --profile dev',
    ])
    expect(server?.requests.map(request => request.url)).toEqual(['/example/v1/example.zip'])
  })

  it('adds https:// to a bare host from the stack', async () => {
    const { context } = await scratch({
      stack: JSON.stringify({
        Stacks: [
          {
            Outputs: [
              { OutputKey: 'Bucket', OutputValue: 'b' },
              { OutputKey: 'Domain', OutputValue: 'assets.example.com' },
            ],
          },
        ],
      }),
      list: '{"RequestCharged": null, "Prefix": "p/"}',
    })
    const result = await publishCommand(
      [
        '--cfn-stack',
        'S',
        '--bucket-output',
        'Bucket',
        '--origin-output',
        'Domain',
        '--prefix',
        'p',
        '--dry-run',
        'dist/example.zip',
      ],
      context,
    )
    expect(result.output[0]).toBe('s3://b/, served at https://assets.example.com')
  })

  it('reports a key holding other bytes, and uploads nothing', async () => {
    const { aws, context, origin } = await scratch({
      list: JSON.stringify({ Contents: [{ Key: 'p/example.zip' }] }),
    })
    await mkdir(join(aws.bucketFolder, 'p'), { recursive: true })
    await writeFile(join(aws.bucketFolder, 'p/example.zip'), 'other bytes')
    const result = await publishCommand(
      ['--bucket', 'b', '--origin', origin, '--prefix', 'p', ...FILES],
      context,
    )
    expect(result.problems).toEqual([
      `p/example.zip holds bytes with SHA-256 ${sha256('other bytes')}, not ${join(context.cwd, 'dist/example.zip')}'s ${sha256('zip bytes')}`,
    ])
    expect(result.output.at(-1)).toBe('uploading nothing')
    expect((await aws.calls()).filter(call => call.startsWith('s3 cp'))).toEqual([])
  })

  it('refuses both ways of naming the bucket, and neither, as usage errors', async () => {
    const { context } = await scratch({})
    const both = await publishCommand(
      ['--bucket', 'b', '--origin', 'https://a', '--cfn-stack', 's', '--prefix', 'p', 'x'],
      context,
    )
    const neither = await publishCommand(['--prefix', 'p', 'dist/example.zip'], context)
    for (const result of [both, neither]) {
      expect(result.usageError).toBe(true)
      expect(result.problems[0]).toMatch(/^name the bucket one way/)
    }
  })

  it('prints its usage with --help', async () => {
    const { context } = await scratch({})
    expect((await publishCommand(['--help'], context)).output[0]).toMatch(
      /^Usage: stellar-build publish /,
    )
  })
})
