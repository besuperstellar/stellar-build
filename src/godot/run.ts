import { spawn } from 'node:child_process'

export type GodotRun = {
  /** The project Godot opens with `--path`, or null to run Godot without a project. */
  projectRoot: string | null
  /** The folder Godot runs in, the current folder when absent. Godot writes its dumps there. */
  workingFolder?: string
  /** Arguments after `--headless`, and `--path <projectRoot>` when there is a project. */
  args: readonly string[]
  /** Lines Godot must print, each compared whole after trimming its end. */
  expectedLines: readonly string[]
  timeoutSeconds: number
}

export type GodotProcessResult = {
  /** The exit code, or null when a signal ended the process. */
  exitCode: number | null
  signal: NodeJS.Signals | null
  /** Standard output and standard error, interleaved as they arrived, split into lines. */
  lines: string[]
  timedOut: boolean
}

/**
 * Runs `godot --headless --path <projectRoot> <args>`, or `godot --headless <args>` without a
 * project, killing it after the timeout.
 */
export function runGodotProcess(godotPath: string, run: GodotRun): Promise<GodotProcessResult> {
  const project = run.projectRoot === null ? [] : ['--path', run.projectRoot]
  return new Promise((resolve, reject) => {
    const child = spawn(godotPath, ['--headless', ...project, ...run.args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: run.workingFolder,
    })
    const chunks: Buffer[] = []
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => chunks.push(chunk))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, run.timeoutSeconds * 1000)
    child.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (exitCode, signal) => {
      clearTimeout(timer)
      const text = Buffer.concat(chunks).toString('utf8')
      const lines = text.split(/\r?\n/)
      if (lines.at(-1) === '') lines.pop()
      resolve({ exitCode, signal, lines, timedOut })
    })
  })
}

/** Returns why a Godot run failed: a timeout, a non-zero exit, and each expected line it lacks. */
export function godotRunProblems(result: GodotProcessResult, run: GodotRun): string[] {
  const problems: string[] = []
  if (result.timedOut) {
    problems.push(`Godot ran longer than ${run.timeoutSeconds} seconds, and was stopped`)
  } else if (result.signal !== null) {
    problems.push(`Godot was ended by ${result.signal}`)
  } else if (result.exitCode !== 0) {
    problems.push(`Godot exited ${result.exitCode}`)
  }
  const printed = new Set(result.lines.map(line => line.trimEnd()))
  for (const line of run.expectedLines) {
    if (!printed.has(line)) problems.push(`Godot printed no "${line}" line`)
  }
  return problems
}
