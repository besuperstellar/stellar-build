import { stat } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { NORMALIZED_RELATIVE_PATH } from '../pinned-files/lock.ts'
import { sha256File } from '../sha256-file.ts'
import { type AwsSettings, listKeys, publicSha256, readStackOutputs, uploadFile } from './aws.ts'
import { type PublishFile, planPublish, publicAddress, publishContentType } from './plan-publish.ts'

const PUBLISH_USAGE = `Usage: stellar-build publish (--bucket <name> --origin <https://host> |
                              --cfn-stack <stack> --bucket-output <key> --origin-output <key>)
                             --prefix <key prefix> <file>… [--content-type <.ext>=<type>…]
                             [--profile <profile>] [--region <region>] [--dry-run]

Uploads files to <prefix>/<file name> in an S3 bucket served over HTTPS. It only adds keys: a key
that already holds the same public bytes is left alone, and a key that holds other bytes is a
problem, so nothing uploads. After the upload it reads each file from its public address and
checks its SHA-256.
  --bucket, --origin           the bucket and the address that serves it
  --cfn-stack <stack>          a CloudFormation stack with outputs naming them, with
  --bucket-output <key>        the output holding the bucket's name, and
  --origin-output <key>        the output holding the address (https:// is added to a bare host)
  --content-type <.ext>=<type> the content type for an extension or a file name (repeatable)
  --profile, --region          passed to aws; without them aws uses its environment
  --dry-run                    prints the plan and uploads nothing`

export async function publishCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, PUBLISH_USAGE, {
    bucket: { type: 'string' },
    origin: { type: 'string' },
    'cfn-stack': { type: 'string' },
    'bucket-output': { type: 'string' },
    'origin-output': { type: 'string' },
    prefix: { type: 'string' },
    'content-type': { type: 'string', multiple: true },
    profile: { type: 'string' },
    region: { type: 'string' },
    'dry-run': { type: 'boolean' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [PUBLISH_USAGE], usageError: false }
  const direct = values.bucket !== undefined || values.origin !== undefined
  const stack =
    values['cfn-stack'] !== undefined ||
    values['bucket-output'] !== undefined ||
    values['origin-output'] !== undefined
  if (direct === stack) {
    return usageProblem(
      'name the bucket one way: --bucket and --origin, or --cfn-stack with --bucket-output and --origin-output',
      PUBLISH_USAGE,
    )
  }
  if (direct && (values.bucket === undefined || values.origin === undefined)) {
    return usageProblem('--bucket and --origin go together', PUBLISH_USAGE)
  }
  if (
    stack &&
    (values['cfn-stack'] === undefined ||
      values['bucket-output'] === undefined ||
      values['origin-output'] === undefined)
  ) {
    return usageProblem(
      '--cfn-stack, --bucket-output and --origin-output go together',
      PUBLISH_USAGE,
    )
  }
  const prefix = values.prefix?.replace(/\/+$/, '')
  if (prefix === undefined || !NORMALIZED_RELATIVE_PATH.test(prefix)) {
    return usageProblem('--prefix takes a key prefix, such as example/v1.0.0', PUBLISH_USAGE)
  }
  if (positionals.length === 0) return usageProblem('give the files to publish', PUBLISH_USAGE)
  const overrides = new Map<string, string>()
  for (const given of values['content-type'] ?? []) {
    const found = /^([^=]+)=(.+)$/.exec(given)
    if (found?.[1] === undefined || found[2] === undefined) {
      return usageProblem(`--content-type ${given}: give <.ext>=<type>`, PUBLISH_USAGE)
    }
    overrides.set(found[1], found[2])
  }
  const names = positionals.map(path => basename(path))
  const repeated = names.find((name, index) => names.indexOf(name) !== index)
  if (repeated !== undefined) {
    return usageProblem(`two files are named ${repeated}, and would share a key`, PUBLISH_USAGE)
  }
  const files: PublishFile[] = []
  for (const given of positionals) {
    const sourcePath = resolve(context.cwd, given)
    const isFile = await stat(sourcePath).then(
      found => found.isFile(),
      () => false,
    )
    if (!isFile) return { problems: [`${given} isn't a file`], output: [], usageError: true }
    files.push({
      key: `${prefix}/${basename(sourcePath)}`,
      sourcePath,
      sha256: await sha256File(sourcePath),
      contentType: publishContentType(basename(sourcePath), overrides),
    })
  }

  const settings: AwsSettings = {
    profile: values.profile ?? null,
    region: values.region ?? null,
    env: context.env,
  }
  let bucket: string
  let origin: string
  if (values.bucket !== undefined && values.origin !== undefined) {
    bucket = values.bucket
    origin = values.origin
  } else {
    const stackName = values['cfn-stack'] ?? ''
    const outputs = await readStackOutputs(stackName, settings)
    if ('problem' in outputs) return { problems: [outputs.problem], output: [], usageError: true }
    const bucketOutput = outputs.get(values['bucket-output'] ?? '')
    const originOutput = outputs.get(values['origin-output'] ?? '')
    const missing = [
      bucketOutput === undefined ? values['bucket-output'] : null,
      originOutput === undefined ? values['origin-output'] : null,
    ].filter(key => key !== null)
    if (bucketOutput === undefined || originOutput === undefined) {
      return {
        problems: [`the ${stackName} stack has no output ${missing.join(' or ')}`],
        output: [],
        usageError: true,
      }
    }
    bucket = bucketOutput
    origin = /^https?:\/\//.test(originOutput) ? originOutput : `https://${originOutput}`
  }
  if (!URL.canParse(origin) || !/^https?:$/.test(new URL(origin).protocol)) {
    return usageProblem(`${origin} isn't an https:// or http:// address`, PUBLISH_USAGE)
  }
  origin = origin.replace(/\/+$/, '')

  const listed = await listKeys(bucket, `${prefix}/`, settings)
  if ('problem' in listed) return { problems: [listed.problem], output: [], usageError: true }
  // Skip origin fetches for keys missing from the bucket listing. CloudFront caches 403 errors
  // for 10 seconds by default and would return that cached 403 to the post-upload hash check.
  const published = new Map<string, string | null>()
  for (const file of files) {
    if (listed.has(file.key)) {
      published.set(file.key, await publicSha256(publicAddress(origin, file.key)))
    }
  }
  const plan = planPublish(files, published)
  const output = [
    `s3://${bucket}/, served at ${origin}`,
    ...plan.unchanged.map(file => `  unchanged  ${file.key}`),
    ...plan.upload.map(
      file => `  upload     ${file.key}  (${file.sourcePath}, ${file.contentType})`,
    ),
  ]
  if (plan.problems.length > 0) {
    return { problems: plan.problems, output: [...output, 'uploading nothing'], usageError: false }
  }
  if (values['dry-run'] === true) {
    return { problems: [], output: [...output, '--dry-run: uploading nothing'], usageError: false }
  }
  const problems: string[] = []
  for (const file of plan.upload) {
    const problem = await uploadFile(bucket, file, settings)
    if (problem !== null) {
      return { problems: [problem], output, usageError: false }
    }
  }
  for (const file of plan.upload) {
    const address = publicAddress(origin, file.key)
    const sha256 = await publicSha256(address)
    if (sha256 === file.sha256) {
      output.push(`checked ${address}`)
    } else {
      problems.push(
        `${address} gives SHA-256 ${sha256 ?? 'nothing'}, not ${file.sha256}; publishing ` +
          'again checks it again and uploads nothing new',
      )
    }
  }
  return { problems, output, usageError: false }
}
