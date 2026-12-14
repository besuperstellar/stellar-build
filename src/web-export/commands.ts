import { stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { CommandContext, CommandResult } from '../command.ts'
import { parseCommandArgs, usageProblem } from '../command.ts'
import { describeError } from '../errors.ts'
import { startWebServer } from './serve.ts'

const DEFAULT_PORT = 8060

const SERVE_WEB_USAGE = `Usage: stellar-build serve-web <folder> [--port <port>]

Serves a web export on 127.0.0.1 with cross-origin isolation headers, until stopped with Ctrl-C.
Its first line of output is the address, http://127.0.0.1:<port>.
  --port <port>  the port, ${DEFAULT_PORT} by default; 0 takes a free one`

/**
 * Serves a web export until the process gets SIGINT or SIGTERM. It prints the address itself, as
 * the first line of standard output, since a harness reads it while the command still runs.
 */
export async function serveWebCommand(
  args: readonly string[],
  context: CommandContext,
): Promise<CommandResult> {
  const parsed = parseCommandArgs(args, SERVE_WEB_USAGE, {
    port: { type: 'string' },
    help: { type: 'boolean' },
  })
  if ('result' in parsed) return parsed.result
  const { values, positionals } = parsed
  if (values.help === true) return { problems: [], output: [SERVE_WEB_USAGE], usageError: false }
  const [folder] = positionals
  if (folder === undefined || positionals.length > 1) {
    return usageProblem('serve-web takes one folder', SERVE_WEB_USAGE)
  }
  const port = Number(values.port ?? DEFAULT_PORT)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return usageProblem('--port takes a port number, or 0', SERVE_WEB_USAGE)
  }
  const root = resolve(context.cwd, folder)
  const isFolder = await stat(root).then(
    found => found.isDirectory(),
    () => false,
  )
  if (!isFolder) return { problems: [`${root} isn't a folder`], output: [], usageError: true }
  let server: Awaited<ReturnType<typeof startWebServer>>
  try {
    server = await startWebServer(root, port)
  } catch (error) {
    return { problems: [`port ${port}: ${describeError(error)}`], output: [], usageError: true }
  }
  process.stdout.write(`${server.url}\n`)
  process.stdout.write(`serving ${root} with cross-origin isolation; Ctrl-C stops\n`)
  await new Promise<void>(resolveStop => {
    process.once('SIGINT', () => resolveStop())
    process.once('SIGTERM', () => resolveStop())
  })
  await server.close()
  return { problems: [], output: [], usageError: false }
}
