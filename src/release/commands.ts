import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { writeReproducibleZip } from '../archives/zip-writer.ts'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { describeError, isErrorCode } from '../errors.ts'
import { parseGdextension } from '../godot/gdextension.ts'
import { NORMALIZED_RELATIVE_PATH } from '../pinned-files/lock.ts'
import { inspectFileHashAndLfs } from '../sha256-file.ts'
import { planRelease, type ReleaseGdextension, type ReleaseTree } from './plan-release.ts'

export const SUMS_FILE = 'SHA256SUMS'

const RELEASE_ZIP_USAGE = `Usage: stellar-build release zip --from <tree>… --folder <folder> --out <file>
                                [--gdextension <path>]

Writes a reproducible zip of the trees, each file under <folder>, then ${SUMS_FILE} beside it. A
path in several trees must have the same bytes in each. Writes nothing when there is a problem.
  --from <tree>         a folder of files to release (repeatable)
  --folder <folder>     the folder the files sit under in the zip, such as addons/example
  --out <file>          the zip to write
  --gdextension <path>  a .gdextension in the trees, by its path in them: every library and
                        dependency it names must be in the trees`

export async function releaseZipCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, RELEASE_ZIP_USAGE, {
    from: { type: 'string', multiple: true },
    folder: { type: 'string' },
    out: { type: 'string' },
    gdextension: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [RELEASE_ZIP_USAGE], usageError: false }
  if (positionals.length > 0) {
    return usageProblem(
      `release zip takes no arguments: ${positionals.join(' ')}`,
      RELEASE_ZIP_USAGE,
    )
  }
  if (values.from === undefined) return usageProblem('give --from <tree>', RELEASE_ZIP_USAGE)
  if (values.folder === undefined || !NORMALIZED_RELATIVE_PATH.test(values.folder)) {
    return usageProblem('--folder takes a relative path, such as addons/example', RELEASE_ZIP_USAGE)
  }
  if (values.out === undefined) return usageProblem('give --out <file>', RELEASE_ZIP_USAGE)
  if (values.gdextension !== undefined && !NORMALIZED_RELATIVE_PATH.test(values.gdextension)) {
    return usageProblem('--gdextension takes a path in the trees', RELEASE_ZIP_USAGE)
  }
  const trees: ReleaseTree[] = []
  const problems: string[] = []
  for (const from of values.from) {
    const read = await readReleaseTree(resolve(context.cwd, from))
    if ('problems' in read) problems.push(...read.problems)
    else trees.push(read.tree)
  }
  if (problems.length > 0) return { problems, output: [], usageError: true }
  let gdextension: ReleaseGdextension | null = null
  if (values.gdextension !== undefined) {
    const path = values.gdextension
    const holder = trees.find(tree => tree.files.has(path))
    if (holder === undefined) {
      return { problems: [`no tree holds ${path}`], output: [], usageError: false }
    }
    const parsedFile = parseGdextension(await readFile(join(holder.root, path), 'utf8'))
    if ('problems' in parsedFile) {
      return {
        problems: parsedFile.problems.map(problem => `${path}: ${problem}`),
        output: [],
        usageError: false,
      }
    }
    gdextension = { path, gdextension: parsedFile }
  }
  const plan = planRelease(trees, values.folder, gdextension)
  if (plan.problems.length > 0) return { problems: plan.problems, output: [], usageError: false }
  const out = resolve(context.cwd, values.out)
  await mkdir(dirname(out), { recursive: true })
  const sha256 = await writeReproducibleZip(plan.inputs, out)
  const sums = join(dirname(out), SUMS_FILE)
  await writeFile(sums, `${sha256}  ${basename(out)}\n`)
  return {
    problems: [],
    output: [
      `${sha256}  ${relative(context.cwd, out)} (${plan.inputs.length} files)`,
      `wrote ${relative(context.cwd, sums)}`,
    ],
    usageError: false,
  }
}

/** Reads a tree's regular files with each file's SHA-256, execute bit, and Git LFS pointer flag. */
export async function readReleaseTree(
  root: string,
): Promise<{ tree: ReleaseTree } | { problems: string[] }> {
  try {
    if (!(await stat(root)).isDirectory()) return { problems: [`${root} isn't a folder`] }
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return { problems: [`${root} doesn't exist`] }
    return { problems: [`${root}: ${describeError(error)}`] }
  }
  const files = new Map<string, { sha256: string; executable: boolean; isLfsPointer: boolean }>()
  const problems: string[] = []
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const absolute = join(entry.parentPath, entry.name)
    const path = relative(root, absolute).split('\\').join('/')
    if (entry.isSymbolicLink()) {
      problems.push(`${absolute} is a symlink, which a release zip doesn't hold`)
    } else if (entry.isFile()) {
      const mode = (await stat(absolute)).mode
      const inspected = await inspectFileHashAndLfs(absolute)
      files.set(path, {
        sha256: inspected.sha256,
        executable: (mode & 0o111) !== 0,
        isLfsPointer: inspected.isLfsPointer,
      })
    }
  }
  return problems.length > 0 ? { problems } : { tree: { root, files } }
}
