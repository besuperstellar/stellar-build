#!/usr/bin/env node
import { homedir } from 'node:os'
import { runCommandLine } from './cli/dispatch.ts'

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

const result = await runCommandLine(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  homeDirectory: homedir(),
  readStdin,
})
for (const line of result.stdout) process.stdout.write(`${line}\n`)
for (const line of result.stderr) process.stderr.write(`${line}\n`)
process.exitCode = result.exitCode
