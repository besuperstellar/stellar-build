const REGEX_SPECIAL = /[.+^${}()|[\]\\]/

/** Compiles a `/` glob pattern (`*`, `?`, `**`, trailing `/`) into an anchored regular expression. */
export function globRegexFromPattern(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '')
  const expanded =
    normalized.length > 1 && normalized.endsWith('/') ? `${normalized.slice(0, -1)}/**` : normalized
  let source = '^'
  let index = 0
  while (index < expanded.length) {
    if (expanded.startsWith('**/', index)) {
      source += '(?:.+/)?'
      index += 3
    } else if (expanded.startsWith('/**', index) && index + 3 === expanded.length) {
      source += '/.+'
      index += 3
    } else if (expanded.startsWith('**', index)) {
      source += '.*'
      index += 2
    } else if (expanded[index] === '*') {
      source += '[^/]*'
      index += 1
    } else if (expanded[index] === '?') {
      source += '[^/]'
      index += 1
    } else {
      const ch = expanded[index] ?? ''
      source += REGEX_SPECIAL.test(ch) ? `\\${ch}` : ch
      index += 1
    }
  }
  source += '$'
  return new RegExp(source)
}

/** Determines if `relativePath` matches `pattern`. */
export function matchesGlobPattern(relativePath: string, pattern: string): boolean {
  const normalizedPath = relativePath.replaceAll('\\', '/').replace(/^\.\//, '')
  return globRegexFromPattern(pattern).test(normalizedPath)
}

/**
 * Determines if `relativePath` matches `patterns`. Positive patterns select matching paths, and
 * `!`-prefixed patterns exclude matching paths.
 */
export function matchesGlobPatterns(relativePath: string, patterns: readonly string[]): boolean {
  const normalizedPath = relativePath.replaceAll('\\', '/').replace(/^\.\//, '')
  let matched = false
  for (const raw of patterns) {
    if (raw.startsWith('!')) {
      if (matched && matchesGlobPattern(normalizedPath, raw.slice(1))) matched = false
    } else if (!matched && matchesGlobPattern(normalizedPath, raw)) {
      matched = true
    }
  }
  return matched
}

/** Reads `[deps]` `source_file="..."` from a Godot `.import` sidecar, or returns null. */
export function sourceFileFromImportText(importText: string): string | null {
  let section = ''
  for (const raw of importText.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith(';') || line.startsWith('#')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim()
      continue
    }
    if (section !== 'deps') continue
    const equals = line.indexOf('=')
    if (equals === -1) continue
    const key = line.slice(0, equals).trim()
    if (key !== 'source_file') continue
    const value = line.slice(equals + 1).trim()
    if (!value.startsWith('"')) return null
    try {
      const parsed: unknown = JSON.parse(value)
      return typeof parsed === 'string' ? parsed : null
    } catch {
      return null
    }
  }
  return null
}
