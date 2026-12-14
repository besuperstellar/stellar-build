import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { PublishFile } from './plan-publish.ts'

/** Every published key is cached for a year and never changes. */
export const CACHE_CONTROL = 'max-age=31536000, immutable'

/** How `aws` runs: its profile and region, else its environment's. */
export type AwsSettings = { profile: string | null; region: string | null; env: NodeJS.ProcessEnv }

/** The fields of `aws cloudformation describe-stacks --output json` that publishing reads. */
export const StackDescriptionSchema = z.object({
  Stacks: z
    .array(
      z.object({
        Outputs: z.array(z.object({ OutputKey: z.string(), OutputValue: z.string() })).optional(),
      }),
    )
    .min(1),
})

/**
 * The fields of `aws s3api list-objects-v2 --no-paginate --output json` that publishing reads. An
 * empty listing has no `Contents`. `listKeys` also takes `null` and an empty output as no keys.
 */
export const ObjectListingSchema = z.union([
  z.null(),
  z.object({
    Contents: z.array(z.object({ Key: z.string() })).optional(),
    IsTruncated: z.boolean().optional(),
    NextContinuationToken: z.string().optional(),
  }),
])

/** Runs `aws` with the settings' profile and region. Returns its standard output, or the problem. */
export function runAws(
  args: readonly string[],
  settings: AwsSettings,
): Promise<{ stdout: string } | { problem: string }> {
  const full = [
    ...args,
    ...(settings.profile === null ? [] : ['--profile', settings.profile]),
    ...(settings.region === null ? [] : ['--region', settings.region]),
  ]
  return new Promise(resolve => {
    execFile(
      'aws',
      full,
      { env: settings.env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ stdout })
        } else if ('code' in error && error.code === 'ENOENT') {
          resolve({ problem: 'publishing needs the AWS CLI, aws, on PATH' })
        } else {
          resolve({
            problem: `aws ${args.slice(0, 2).join(' ')} failed: ${stderr.trim() || error.message}`,
          })
        }
      },
    )
  })
}

/** Returns a CloudFormation stack's outputs by key, or the problem. */
export async function readStackOutputs(
  stack: string,
  settings: AwsSettings,
): Promise<Map<string, string> | { problem: string }> {
  const ran = await runAws(
    ['cloudformation', 'describe-stacks', '--stack-name', stack, '--output', 'json'],
    settings,
  )
  if ('problem' in ran) return ran
  const parsed = StackDescriptionSchema.safeParse(parseJson(ran.stdout))
  if (!parsed.success) {
    return { problem: `aws cloudformation describe-stacks printed no stack ${stack}` }
  }
  return new Map(
    (parsed.data.Stacks[0]?.Outputs ?? []).map(output => [output.OutputKey, output.OutputValue]),
  )
}

/** Returns every key under `prefix` in the bucket, reading each page of the listing. */
export async function listKeys(
  bucket: string,
  prefix: string,
  settings: AwsSettings,
): Promise<Set<string> | { problem: string }> {
  const keys = new Set<string>()
  let token: string | null = null
  for (;;) {
    const ran = await runAws(
      [
        's3api',
        'list-objects-v2',
        '--bucket',
        bucket,
        '--prefix',
        prefix,
        '--no-paginate',
        '--output',
        'json',
        ...(token === null ? [] : ['--continuation-token', token]),
      ],
      settings,
    )
    if ('problem' in ran) return ran
    const parsed = ObjectListingSchema.safeParse(
      ran.stdout.trim() === '' ? null : parseJson(ran.stdout),
    )
    if (!parsed.success) {
      return {
        problem: `aws s3api list-objects-v2 printed a listing it can't read: ${ran.stdout.slice(0, 200)}`,
      }
    }
    if (parsed.data === null) return keys
    for (const object of parsed.data.Contents ?? []) keys.add(object.Key)
    if (parsed.data.IsTruncated !== true || parsed.data.NextContinuationToken === undefined) {
      return keys
    }
    token = parsed.data.NextContinuationToken
  }
}

/** Uploads a file with a year of immutable caching and its content type. Returns the problem, or null. */
export async function uploadFile(
  bucket: string,
  file: PublishFile,
  settings: AwsSettings,
): Promise<string | null> {
  const ran = await runAws(
    [
      's3',
      'cp',
      file.sourcePath,
      `s3://${bucket}/${file.key}`,
      '--cache-control',
      CACHE_CONTROL,
      '--content-type',
      file.contentType,
      '--only-show-errors',
    ],
    settings,
  )
  return 'problem' in ran ? ran.problem : null
}

/** Returns the SHA-256 of the bytes at a public address, or null when it can't be read. */
export async function publicSha256(address: string): Promise<string | null> {
  try {
    const response = await fetch(address, { headers: { 'User-Agent': 'stellar-build' } })
    if (!response.ok || response.body === null) {
      await response.body?.cancel()
      return null
    }
    const hash = createHash('sha256')
    for await (const chunk of response.body) hash.update(chunk)
    return hash.digest('hex')
  } catch {
    return null
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
