import { z } from 'zod'

/** Relative, normalized, with no `.` or `..` segment, no empty segment and no backslash. */
export const NORMALIZED_RELATIVE_PATH =
  /^(?!\.\.?(?:\/|$))(?!.*\/\.\.?(?:\/|$))[^/\\]+(?:\/[^/\\]+)*$/

const PATH_MESSAGE = 'must be a relative path with no . or .. segment, no empty segment and no \\'

export const Sha256Schema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'must be 64 lowercase hexadecimal digits')
  .brand<'Sha256'>()
export const RepoPathSchema = z
  .string()
  .regex(NORMALIZED_RELATIVE_PATH, PATH_MESSAGE)
  .brand<'RepoPath'>()
export const HostSchema = z.enum(['macos-arm64', 'macos-x86_64', 'linux-x86_64'])

export type Sha256 = z.infer<typeof Sha256Schema>
export type RepoPath = z.infer<typeof RepoPathSchema>
export type Host = z.infer<typeof HostSchema>

const NameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/, 'must be letters, digits, ., _, + and -')
const ArchivePathSchema = z.string().regex(NORMALIZED_RELATIVE_PATH, PATH_MESSAGE)
const SizeSchema = z.int().min(0)

const common = {
  name: NameSchema,
  group: NameSchema.optional(),
  hosts: z.array(HostSchema).min(1).optional(),
}
const urlSource = { url: z.url({ protocol: /^https?$/ }) }
const githubSource = {
  github: z.strictObject({
    repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'must be <owner>/<name>'),
    tag: z.string().min(1),
    asset: z.string().min(1),
  }),
}
const download = { sha256: Sha256Schema, size: SizeSchema }
const fileInstall = { path: RepoPathSchema.optional(), executable: z.boolean().optional() }
const extractInstall = {
  path: RepoPathSchema.optional(),
  executable: z.boolean().optional(),
  extract: z.strictObject({ member: ArchivePathSchema, sha256: Sha256Schema }),
}
const unzipInstall = {
  path: RepoPathSchema,
  unzip: z.strictObject({ folder: ArchivePathSchema }),
}
const unpackInstall = {
  unpack: z.strictObject({
    format: z.enum(['tar.gz', 'zip']),
    executable: RepoPathSchema.optional(),
    stripSingleTopFolder: z.boolean().optional(),
  }),
}

/**
 * The entry variants, one per source and way to install. An `extract` entry without `sha256` and
 * `size` is read by HTTP range requests, so `extractByRange` is a separate variant.
 */
const entryVariants = {
  url: {
    file: z.strictObject({ ...common, ...urlSource, ...download, ...fileInstall }),
    extract: z.strictObject({ ...common, ...urlSource, ...download, ...extractInstall }),
    extractByRange: z.strictObject({ ...common, ...urlSource, ...extractInstall }),
    unzip: z.strictObject({ ...common, ...urlSource, ...download, ...unzipInstall }),
    unpack: z.strictObject({ ...common, ...urlSource, ...download, ...unpackInstall }),
  },
  github: {
    file: z.strictObject({ ...common, ...githubSource, ...download, ...fileInstall }),
    extract: z.strictObject({ ...common, ...githubSource, ...download, ...extractInstall }),
    extractByRange: z.strictObject({ ...common, ...githubSource, ...extractInstall }),
    unzip: z.strictObject({ ...common, ...githubSource, ...download, ...unzipInstall }),
    unpack: z.strictObject({ ...common, ...githubSource, ...download, ...unpackInstall }),
  },
} as const

export const LockEntrySchema = z.union([
  entryVariants.url.file,
  entryVariants.url.extract,
  entryVariants.url.extractByRange,
  entryVariants.url.unzip,
  entryVariants.url.unpack,
  entryVariants.github.file,
  entryVariants.github.extract,
  entryVariants.github.extractByRange,
  entryVariants.github.unzip,
  entryVariants.github.unpack,
])

export type LockEntry = z.infer<typeof LockEntrySchema>

export const LockFileSchema = z
  .strictObject({
    $schema: z.string().optional(),
    about: z.string().optional(),
    files: z
      .array(LockEntrySchema)
      // Run reportDuplicateNames even when an entry fails validation so duplicate names appear
      // alongside other lock problems.
      .superRefine(reportDuplicateNames, { when: payload => Array.isArray(payload.value) })
      .meta({
        description:
          'Every pinned file. Names must be unique: stellar-build checks that, and this schema does not.',
      }),
  })
  .meta({
    title: 'pinned-files.json',
    description: 'Files pinned by SHA-256, fetched by stellar-build fetch.',
  })

export type LockFile = z.infer<typeof LockFileSchema>

export type Source =
  | { kind: 'url'; url: URL }
  | { kind: 'github'; repo: string; tag: string; asset: string }

export type Install =
  | { kind: 'file'; path: RepoPath | null; executable: boolean }
  | {
      kind: 'extract'
      path: RepoPath | null
      member: string
      memberSha256: Sha256
      executable: boolean
    }
  | { kind: 'unzip'; path: RepoPath; folder: string }
  | {
      kind: 'unpack'
      format: 'tar.gz' | 'zip'
      executable: RepoPath | null
      stripSingleTopFolder: boolean
    }

export const PinnedFileSchema = LockEntrySchema.transform(toPinnedFile)
export type PinnedFile = z.output<typeof PinnedFileSchema>

export type ParsedLock = { ok: true; files: PinnedFile[] } | { ok: false; problems: string[] }

/** Parses a lock, listing every problem with the entry and the field it concerns. */
export function parseLock(json: unknown): ParsedLock {
  const result = LockFileSchema.safeParse(json)
  if (result.success) return { ok: true, files: result.data.files.map(toPinnedFile) }
  const rawFiles = isRecord(json) && Array.isArray(json.files) ? json.files : []
  const invalidEntries = new Set<number>()
  const problems: string[] = []
  for (const issue of result.error.issues) {
    const [first, index] = issue.path
    if (first === 'files' && typeof index === 'number' && issue.code !== 'custom') {
      invalidEntries.add(index)
    } else {
      const where = issue.path.length === 0 ? 'the lock' : formatPath(issue.path)
      problems.push(`${where}: ${issue.message}`)
    }
  }
  const entryProblems = [...invalidEntries]
    .sort((left, right) => left - right)
    .flatMap(index => diagnoseEntry(rawFiles[index], index))
  return { ok: false, problems: [...entryProblems, ...problems] }
}

function toPinnedFile(entry: LockEntry): {
  name: string
  source: Source
  download: { sha256: Sha256; sizeInBytes: number } | null
  install: Install
  group: string | null
  hosts: Host[] | null
} {
  const source: Source =
    'url' in entry ? { kind: 'url', url: new URL(entry.url) } : { kind: 'github', ...entry.github }
  const download = 'sha256' in entry ? { sha256: entry.sha256, sizeInBytes: entry.size } : null
  let install: Install
  if ('unzip' in entry) {
    install = { kind: 'unzip', path: entry.path, folder: entry.unzip.folder }
  } else if ('unpack' in entry) {
    install = {
      kind: 'unpack',
      format: entry.unpack.format,
      executable: entry.unpack.executable ?? null,
      stripSingleTopFolder: entry.unpack.stripSingleTopFolder ?? false,
    }
  } else if ('extract' in entry) {
    install = {
      kind: 'extract',
      path: entry.path ?? null,
      member: entry.extract.member,
      memberSha256: entry.extract.sha256,
      executable: entry.executable ?? false,
    }
  } else {
    install = { kind: 'file', path: entry.path ?? null, executable: entry.executable ?? false }
  }
  return {
    name: entry.name,
    source,
    download,
    install,
    group: entry.group ?? null,
    hosts: entry.hosts ?? null,
  }
}

function reportDuplicateNames(files: unknown[], context: z.RefinementCtx): void {
  const seen = new Map<string, number>()
  files.forEach((file, index) => {
    if (!isRecord(file) || typeof file.name !== 'string') return
    const first = seen.get(file.name)
    if (first === undefined) {
      seen.set(file.name, index)
    } else {
      context.addIssue({
        code: 'custom',
        path: [index, 'name'],
        message: `"${file.name}" is also the name of files[${first}]; names must be unique`,
      })
    }
  })
}

const SOURCE_KEYS = ['url', 'github'] as const
const INSTALL_KEYS = ['extract', 'unzip', 'unpack'] as const

/** Returns the problems of one entry, judged against the variant its keys choose. */
function diagnoseEntry(raw: unknown, index: number): string[] {
  if (!isRecord(raw)) return [`files[${index}]: must be an object`]
  const label = typeof raw.name === 'string' ? `files[${index}] ("${raw.name}")` : `files[${index}]`
  const sources = SOURCE_KEYS.filter(key => key in raw)
  const installs = INSTALL_KEYS.filter(key => key in raw)
  const shapeProblems: string[] = []
  if (sources.length > 1) shapeProblems.push(`${label}: has two sources, url and github; give one`)
  if (sources.length === 0) shapeProblems.push(`${label}: has no source; give url or github`)
  if (installs.length > 1) {
    shapeProblems.push(
      `${label}: has ${installs.join(' and ')}; give at most one of extract, unzip and unpack`,
    )
  }
  const [source] = sources
  if (shapeProblems.length > 0 || source === undefined) return shapeProblems
  const [install = 'file'] = installs
  const variants = entryVariants[source]
  const variant =
    install === 'extract' && !('sha256' in raw) && !('size' in raw)
      ? variants.extractByRange
      : variants[install]
  const result = variant.safeParse(raw)
  if (result.success) return []
  return result.error.issues.flatMap(issue => {
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map(key => {
        const where = issue.path.length === 0 ? key : `${formatPath(issue.path)}.${key}`
        return `${label}: ${where}: not allowed ${installDescription(install, issue.path, key)}`
      })
    }
    const missing = issue.code === 'invalid_type' && issue.input === undefined
    return [`${label}: ${formatPath(issue.path)}: ${missing ? 'required' : issue.message}`]
  })
}

function installDescription(
  install: 'file' | (typeof INSTALL_KEYS)[number],
  path: readonly PropertyKey[],
  key: string,
): string {
  if (path.length > 0) return 'here'
  if (install === 'unpack' && key === 'path') {
    return 'with unpack: the archive unpacks into the cache, and pinned-path prints its folder'
  }
  if (install === 'file') return 'on an entry without extract, unzip or unpack'
  return `with ${install}`
}

function formatPath(path: readonly PropertyKey[]): string {
  return path
    .map((part, index) =>
      typeof part === 'number' ? `[${part}]` : `${index === 0 ? '' : '.'}${String(part)}`,
    )
    .join('')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
