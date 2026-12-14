import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generateSchemaFiles, PackageJsonSchema } from '../src/schemas.ts'

const root = join(import.meta.dirname, '..')
const check = process.argv.includes('--check')
const packageJson = PackageJsonSchema.parse(
  JSON.parse(await readFile(join(root, 'package.json'), 'utf8')),
)
let stale = 0
for (const { file, text } of generateSchemaFiles(packageJson.version)) {
  const path = join(root, 'schemas', file)
  if (!check) {
    await writeFile(path, text)
    continue
  }
  const committed = await readFile(path, 'utf8').catch(() => null)
  if (committed !== text) {
    console.error(`schemas/${file} differs from its Zod schema: run make schemas`)
    stale += 1
  }
}
process.exitCode = stale === 0 ? 0 : 1
