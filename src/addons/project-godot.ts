import type { ResolvedAddonPackage } from './dependency-graph.ts'

/** Returns problems when two addons map the same `[typescript] imports` key to different targets. */
export function addonImportsProblems(addons: readonly ResolvedAddonPackage[]): string[] {
  return collectAddonImports(addons).problems
}

function collectAddonImports(addons: readonly ResolvedAddonPackage[]): {
  imports: Map<string, string>
  problems: string[]
} {
  const seen = new Map<string, { target: string; owner: string }>()
  const problems: string[] = []
  const ordered = [...addons].sort(
    (left, right) =>
      compare(left.addon.folder, right.addon.folder) || compare(left.name, right.name),
  )
  for (const resolved of ordered) {
    const owner = `${resolved.name}@${resolved.version}`
    for (const [specifier, target] of Object.entries(resolved.addon.imports ?? {}).sort(
      ([left], [right]) => compare(left, right),
    )) {
      const existing = seen.get(specifier)
      if (existing === undefined) {
        seen.set(specifier, { target, owner })
      } else if (existing.target !== target) {
        problems.push(
          `[typescript] imports key "${specifier}" conflicts between ${existing.owner} (${existing.target}) and ${owner} (${target})`,
        )
      }
    }
  }
  const imports = new Map<string, string>()
  for (const [specifier, entry] of [...seen.entries()].sort(([left], [right]) =>
    compare(left, right),
  )) {
    imports.set(specifier, entry.target)
  }
  return { imports, problems }
}

/**
 * Updates `[editor_plugins]` and `[typescript]` in `project.godot` text from `addons`, preserving
 * comments, non-addon entries, and every other section deterministically.
 */
export function updatedProjectGodotFromAddons(
  projectGodotText: string,
  addons: readonly ResolvedAddonPackage[],
): { text: string; problems: string[] } {
  const collectedImports = collectAddonImports(addons)
  if (collectedImports.problems.length > 0) {
    return { text: projectGodotText, problems: collectedImports.problems }
  }

  const ordered = [...addons].sort(
    (left, right) =>
      compare(left.addon.folder, right.addon.folder) || compare(left.name, right.name),
  )
  const addonPlugins = new Set<string>()
  const addonEvaluateAtStart = new Set<string>()
  const addonExcludes: string[] = []
  for (const resolved of ordered) {
    for (const plugin of resolved.addon.editorPlugins ?? []) addonPlugins.add(plugin)
    for (const entry of resolved.addon.evaluateAtStart ?? []) addonEvaluateAtStart.add(entry)
    for (const pattern of resolved.addon.exclude ?? []) {
      if (!addonExcludes.includes(pattern)) addonExcludes.push(pattern)
    }
  }

  const parsed = parseProjectGodotSections(projectGodotText)
  const editorPluginsSection = parsed.sections.find(section => section.name === 'editor_plugins')
  const typescriptSection = parsed.sections.find(section => section.name === 'typescript')

  const existingPlugins = parsePackedStringArray(
    findSectionKeyValue(editorPluginsSection, 'enabled'),
  ).filter(entry => !entry.startsWith('res://addons/'))
  const mergedPlugins = [...new Set([...existingPlugins, ...addonPlugins])].sort(compare)
  const nextEnabledText =
    mergedPlugins.length > 0 ? formatPackedStringArray(mergedPlugins) : undefined

  const existingImports = parseStringDictionary(findSectionKeyValue(typescriptSection, 'imports'))
  const mergedImports = new Map<string, string>()
  for (const [key, value] of existingImports) {
    if (!value.startsWith('res://addons/')) mergedImports.set(key, value)
  }
  for (const [key, value] of collectedImports.imports) {
    mergedImports.set(key, value)
  }
  const nextImportsText = mergedImports.size > 0 ? formatStringDictionary(mergedImports) : undefined

  const existingEvaluate = parsePackedStringArray(
    findSectionKeyValue(typescriptSection, 'modules/evaluate_at_start'),
  ).filter(entry => !entry.startsWith('res://addons/'))
  const mergedEvaluate = [...new Set([...existingEvaluate, ...addonEvaluateAtStart])].sort(compare)
  const nextEvaluateText =
    mergedEvaluate.length > 0 ? formatPackedStringArray(mergedEvaluate) : undefined

  const existingExclude = parsePackedStringArray(
    findSectionKeyValue(typescriptSection, 'modules/exclude'),
  )
  const mergedExclude = [...new Set([...existingExclude, ...addonExcludes])]
  const nextExcludeText =
    mergedExclude.length > 0 ? formatPackedStringArray(mergedExclude) : undefined

  const outBlocks: string[] = []
  const headerTrimmed = trimTrailingBlankLines(parsed.headerLines)
  if (headerTrimmed.length > 0) outBlocks.push(headerTrimmed.join('\n'))

  let wroteEditorPlugins = false
  let wroteTypescript = false
  for (const section of parsed.sections) {
    if (section.name === 'editor_plugins') {
      wroteEditorPlugins = true
      const rendered = renderUpdatedSection('editor_plugins', section.items, [
        ['enabled', nextEnabledText],
      ])
      if (rendered !== null) outBlocks.push(rendered)
    } else if (section.name === 'typescript') {
      wroteTypescript = true
      const rendered = renderUpdatedSection('typescript', section.items, [
        ['imports', nextImportsText],
        ['modules/evaluate_at_start', nextEvaluateText],
        ['modules/exclude', nextExcludeText],
      ])
      if (rendered !== null) outBlocks.push(rendered)
    } else {
      outBlocks.push(renderRawSection(section))
    }
  }

  if (!wroteEditorPlugins) {
    const rendered = renderUpdatedSection('editor_plugins', [], [['enabled', nextEnabledText]])
    if (rendered !== null) outBlocks.push(rendered)
  }
  if (!wroteTypescript) {
    const rendered = renderUpdatedSection(
      'typescript',
      [],
      [
        ['imports', nextImportsText],
        ['modules/evaluate_at_start', nextEvaluateText],
        ['modules/exclude', nextExcludeText],
      ],
    )
    if (rendered !== null) outBlocks.push(rendered)
  }

  const text = outBlocks.length === 0 ? '' : `${outBlocks.join('\n\n')}\n`
  return { text, problems: [] }
}

type SectionItem =
  | { kind: 'raw'; lines: string[] }
  | { kind: 'entry'; key: string; valueText: string; rawLines: string[] }

type ParsedSection = {
  name: string
  headerLine: string
  items: SectionItem[]
}

function parseProjectGodotSections(text: string): {
  headerLines: string[]
  sections: ParsedSection[]
} {
  const lines = text.split(/\r?\n/)
  if (lines.at(-1) === '') lines.pop()
  const headerLines: string[] = []
  const sections: ParsedSection[] = []
  let current: ParsedSection | null = null
  let index = 0

  while (index < lines.length) {
    const raw = lines[index] ?? ''
    const trimmed = raw.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      current = { name: trimmed.slice(1, -1).trim(), headerLine: raw, items: [] }
      sections.push(current)
      index += 1
      continue
    }
    if (current === null) {
      headerLines.push(raw)
      index += 1
      continue
    }
    if (trimmed === '' || trimmed.startsWith(';') || trimmed.startsWith('#')) {
      current.items.push({ kind: 'raw', lines: [raw] })
      index += 1
      continue
    }
    const equals = raw.indexOf('=')
    if (equals === -1) {
      current.items.push({ kind: 'raw', lines: [raw] })
      index += 1
      continue
    }
    const key = raw.slice(0, equals).trim()
    let valueText = raw.slice(equals + 1).trim()
    const rawLines = [raw]
    index += 1
    while (!isExpressionBalanced(valueText) && index < lines.length) {
      const continuation = lines[index] ?? ''
      rawLines.push(continuation)
      valueText += `\n${continuation}`
      index += 1
    }
    current.items.push({ kind: 'entry', key, valueText, rawLines })
  }

  return { headerLines, sections }
}

function findSectionKeyValue(section: ParsedSection | undefined, key: string): string | null {
  if (section === undefined) return null
  const found = section.items.find(item => item.kind === 'entry' && item.key === key)
  return found !== undefined && found.kind === 'entry' ? found.valueText : null
}

function renderRawSection(section: ParsedSection): string {
  const bodyLines = trimTrailingBlankLines(
    section.items.flatMap(item => (item.kind === 'raw' ? item.lines : item.rawLines)),
  )
  return [section.headerLine, ...bodyLines].join('\n')
}

function renderUpdatedSection(
  name: string,
  existingItems: readonly SectionItem[],
  updates: readonly (readonly [string, string | undefined])[],
): string | null {
  const updateMap = new Map<string, string | undefined>(updates)
  const placed = new Set<string>()
  const bodyLines: string[] = []

  for (const item of existingItems) {
    if (item.kind === 'raw') {
      bodyLines.push(...item.lines)
      continue
    }
    if (!updateMap.has(item.key)) {
      bodyLines.push(...item.rawLines)
      continue
    }
    placed.add(item.key)
    const replacement = updateMap.get(item.key)
    if (replacement !== undefined) {
      bodyLines.push(`${item.key}=${replacement}`)
    }
  }

  const missingUpdates = updates.filter(([key, value]) => !placed.has(key) && value !== undefined)
  if (missingUpdates.length > 0) {
    if (bodyLines.length === 0) bodyLines.push('')
    for (const [key, value] of missingUpdates) {
      if (value !== undefined) bodyLines.push(`${key}=${value}`)
    }
  }

  const trimmedBody = trimLeadingAndTrailingBlankLines(bodyLines)
  if (trimmedBody.length === 0) return null
  return [`[${name}]`, '', ...trimmedBody].join('\n')
}

function trimTrailingBlankLines(lines: readonly string[]): string[] {
  const copy = [...lines]
  while (copy.length > 0 && (copy.at(-1) ?? '').trim() === '') copy.pop()
  return copy
}

function trimLeadingAndTrailingBlankLines(lines: readonly string[]): string[] {
  const copy = trimTrailingBlankLines(lines)
  while (copy.length > 0 && (copy[0] ?? '').trim() === '') copy.shift()
  return copy
}

function isExpressionBalanced(text: string): boolean {
  let depth = 0
  let inString = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (inString) {
      if (ch === '\\') index += 1
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
    } else if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1
    } else if (ch === '}' || ch === ']' || ch === ')') {
      depth -= 1
    }
  }
  return depth <= 0 && !inString
}

function parsePackedStringArray(valueText: string | null): string[] {
  if (valueText === null) return []
  const trimmed = valueText.trim()
  const prefix = 'PackedStringArray('
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(')')) return []
  const inner = trimmed.slice(prefix.length, -1).trim()
  if (inner === '') return []
  try {
    const parsed: unknown = JSON.parse(`[${inner}]`)
    return Array.isArray(parsed) && parsed.every(item => typeof item === 'string') ? parsed : []
  } catch {
    return []
  }
}

function formatPackedStringArray(values: readonly string[]): string {
  return `PackedStringArray(${values.map(value => JSON.stringify(value)).join(', ')})`
}

function parseStringDictionary(valueText: string | null): Map<string, string> {
  const result = new Map<string, string>()
  if (valueText === null) return result
  try {
    const parsed: unknown = JSON.parse(valueText)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return result
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'string') result.set(key, value)
    }
  } catch {
    return result
  }
  return result
}

function formatStringDictionary(entries: ReadonlyMap<string, string>): string {
  const lines = [...entries.entries()]
    .sort(([left], [right]) => compare(left, right))
    .map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`)
  return `{\n${lines.join(',\n')}\n}`
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
