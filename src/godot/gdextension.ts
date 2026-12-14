import { posix } from 'node:path'

export type Gdextension = {
  entrySymbol: string | null
  compatibilityMinimum: string | null
  /** `[libraries]`, in the file's order, each key split into its feature tags. */
  libraries: { featureTags: string[]; path: string }[]
  /** `[dependencies]`, in the file's order, each value's paths (the dictionary's keys). */
  dependencies: { featureTags: string[]; paths: string[] }[]
}

type ConfigValue = { key: string; text: string; line: number }

/**
 * Reads a `.gdextension` file, in Godot's ConfigFile format: `[section]` lines, `key = value` lines
 * (a value may continue over several lines while a bracket or brace is open), and comment lines
 * starting with `;` or `#`. Lists every problem at once.
 */
export function parseGdextension(text: string): Gdextension | { problems: string[] } {
  const problems: string[] = []
  const sections = readSections(text, problems)
  const configuration = sections.get('configuration') ?? []
  const stringSetting = (key: string): string | null => {
    const found = configuration.find(value => value.key === key)
    if (found === undefined) return null
    const parsed = parseString(found.text)
    if (parsed === null) problems.push(`line ${found.line}: ${key} isn't a string`)
    return parsed
  }
  const gdextension: Gdextension = {
    entrySymbol: stringSetting('entry_symbol'),
    compatibilityMinimum: stringSetting('compatibility_minimum'),
    libraries: [],
    dependencies: [],
  }
  for (const value of sections.get('libraries') ?? []) {
    const path = parseString(value.text)
    if (path === null) {
      problems.push(`line ${value.line}: [libraries] ${value.key} isn't a path`)
      continue
    }
    gdextension.libraries.push({ featureTags: featureTags(value.key), path })
  }
  for (const value of sections.get('dependencies') ?? []) {
    const paths = parsePathDictionary(value.text)
    if (paths === null) {
      problems.push(`line ${value.line}: [dependencies] ${value.key} isn't a dictionary of paths`)
      continue
    }
    gdextension.dependencies.push({ featureTags: featureTags(value.key), paths })
  }
  return problems.length > 0 ? { problems } : gdextension
}

/**
 * Returns the library Godot 4.7.2 loads with these feature tags, as the file names it, or null.
 * As `find_extension_library` does, it takes the `[libraries]` key with every tag present and the
 * most tags, the first of them on a tie.
 */
export function selectLibraryForFeatures(
  gdextension: Gdextension,
  features: ReadonlySet<string>,
): string | null {
  let best: { featureTags: string[]; path: string } | null = null
  for (const library of gdextension.libraries) {
    const allPresent = library.featureTags.every(tag => features.has(tag))
    if (allPresent && library.featureTags.length > (best?.featureTags.length ?? 0)) best = library
  }
  return best === null || best.path === '' ? null : best.path
}

/** Returns every library and dependency path the file names, for any feature tags, once each. */
export function namedFiles(gdextension: Gdextension): string[] {
  return [
    ...new Set([
      ...gdextension.libraries.map(library => library.path),
      ...gdextension.dependencies.flatMap(dependency => dependency.paths),
    ]),
  ]
}

/**
 * Returns the project path of a file that the `.gdextension` at project path `gdextensionPath`
 * names. Godot reads a `res://` path from the project root, and a relative path from the
 * `.gdextension` file's folder.
 */
export function resolveGdextensionPath(gdextensionPath: string, named: string): string {
  if (named.startsWith('res://')) return named.slice('res://'.length)
  if (posix.isAbsolute(named)) return named
  return posix.normalize(posix.join(posix.dirname(gdextensionPath), named))
}

function featureTags(key: string): string[] {
  return key.split('.').map(tag => tag.trim())
}

function readSections(text: string, problems: string[]): Map<string, ConfigValue[]> {
  const sections = new Map<string, ConfigValue[]>()
  let current: ConfigValue[] | null = null
  let pending: ConfigValue | null = null
  const lines = text.split(/\r?\n/)
  for (const [index, raw] of lines.entries()) {
    if (pending !== null) {
      pending.text += `\n${raw}`
      if (isComplete(pending.text)) pending = null
      continue
    }
    const line = raw.trim()
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      const name = line.slice(1, -1).trim()
      current = sections.get(name) ?? []
      sections.set(name, current)
      continue
    }
    const equals = line.indexOf('=')
    if (equals === -1) {
      problems.push(`line ${index + 1}: neither a [section] nor a key = value`)
      continue
    }
    const value = {
      key: line.slice(0, equals).trim(),
      text: line.slice(equals + 1).trim(),
      line: index + 1,
    }
    current?.push(value)
    if (!isComplete(value.text)) pending = value
  }
  if (pending !== null) problems.push(`line ${pending.line}: ${pending.key}'s value never ends`)
  return sections
}

/** Determines if every bracket, brace and parenthesis in `text` outside a string is closed. */
function isComplete(text: string): boolean {
  let depth = 0
  let inString = false
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index]
    if (inString) {
      if (character === '\\') index += 1
      else if (character === '"') inString = false
    } else if (character === '"') {
      inString = true
    } else if (character === '{' || character === '[' || character === '(') {
      depth += 1
    } else if (character === '}' || character === ']' || character === ')') {
      depth -= 1
    }
  }
  return depth <= 0 && !inString
}

/** Returns a quoted value's string, a value written without quotes as it is, or null otherwise. */
function parseString(text: string): string | null {
  if (!text.startsWith('"')) return /^[{[(]/.test(text) ? null : text
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'string' ? parsed : null
  } catch {
    return null
  }
}

function parsePathDictionary(text: string): string[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  return Object.keys(parsed)
}
