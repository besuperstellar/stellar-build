/**
 * An `AndroidManifest.xml` element. Attributes in the Android namespace are named `android:<name>`
 * whatever prefix the file gives that namespace, and every value is a string: booleans are `true`
 * or `false`.
 */
export type ManifestTree = {
  name: string
  attributes: Record<string, string>
  children: ManifestTree[]
}

const ANDROID_NAMESPACE = 'http://schemas.android.com/apk/res/android'
const GODOT_PLUGIN_PREFIX = 'org.godotengine.plugin.v2.'

/** Reads a plain-text `AndroidManifest.xml`, as an `.aar` holds it, into its root element. */
export function parseManifestXml(text: string): ManifestTree {
  const reader = new XmlReader(text)
  const root = reader.readDocument()
  if (root === null) throw new Error('AndroidManifest.xml has no root element')
  return root
}

/**
 * Reads the output of `aapt2 dump xmltree <apk> --file AndroidManifest.xml` into its root element.
 * Each element's children are the elements indented further below it. aapt2 names an attribute in
 * the Android namespace by the namespace's URI (`http://schemas.android.com/apk/res/android:name`)
 * or by its prefix (`android:name`), and prints a boolean as `true` or as `(type 0x12)0xffffffff`,
 * depending on its version.
 */
export function parseAapt2Xmltree(output: string): ManifestTree {
  let root: ManifestTree | null = null
  const open: { indent: number; element: ManifestTree }[] = []
  for (const line of output.split(/\r?\n/)) {
    const element = /^(\s*)E: (\S+)/.exec(line)
    if (element !== null) {
      const indent = element[1]?.length ?? 0
      const created: ManifestTree = { name: element[2] ?? '', attributes: {}, children: [] }
      while ((open.at(-1)?.indent ?? -1) >= indent) open.pop()
      const parent = open.at(-1)
      if (parent !== undefined) parent.element.children.push(created)
      else if (root === null) root = created
      open.push({ indent, element: created })
      continue
    }
    const attribute = /^\s*A: ([^=(]+?)(?:\(0x[0-9a-fA-F]+\))?=(.*)$/.exec(line)
    const current = open.at(-1)
    if (attribute === null || current === undefined) continue
    const name = (attribute[1] ?? '').replace(`${ANDROID_NAMESPACE}:`, 'android:')
    current.element.attributes[name] = aapt2Value(attribute[2] ?? '')
  }
  if (root === null) throw new Error('aapt2 printed no manifest element')
  return root
}

function aapt2Value(written: string): string {
  const quoted = /^"(.*)" \(Raw: ".*"\)$/.exec(written) ?? /^"(.*)"$/.exec(written)
  if (quoted !== null) return (quoted[1] ?? '').replace(/\\(["\\])/g, '$1')
  const typedBoolean = /^\(type 0x12\)0x([0-9a-fA-F]+)$/.exec(written)
  if (typedBoolean !== null)
    return Number.parseInt(typedBoolean[1] ?? '0', 16) === 0 ? 'false' : 'true'
  return written
}

/** Returns the elements below `element` named `name`, at any depth. */
export function manifestElements(element: ManifestTree, name: string): ManifestTree[] {
  return element.children.flatMap(child => [
    ...(child.name === name ? [child] : []),
    ...manifestElements(child, name),
  ])
}

/** Returns the activities and activity aliases with a MAIN action and a LAUNCHER category. */
export function launcherActivities(
  manifest: ManifestTree,
): { name: string; exported: boolean | null }[] {
  const activities = [
    ...manifestElements(manifest, 'activity'),
    ...manifestElements(manifest, 'activity-alias'),
  ]
  return activities
    .filter(activity =>
      activity.children.some(
        filter =>
          filter.name === 'intent-filter' &&
          filter.children.some(
            child =>
              child.name === 'action' &&
              child.attributes['android:name'] === 'android.intent.action.MAIN',
          ) &&
          filter.children.some(
            child =>
              child.name === 'category' &&
              child.attributes['android:name'] === 'android.intent.category.LAUNCHER',
          ),
      ),
    )
    .map(activity => {
      const exported = activity.attributes['android:exported']
      return {
        name: activity.attributes['android:name'] ?? '',
        exported: exported === 'true' ? true : exported === 'false' ? false : null,
      }
    })
}

/** Returns the permissions `<uses-permission>` names. */
export function manifestPermissions(manifest: ManifestTree): string[] {
  return manifest.children
    .filter(child => child.name === 'uses-permission')
    .flatMap(child => {
      const name = child.attributes['android:name']
      return name === undefined ? [] : [name]
    })
}

/**
 * Returns the Godot plugins the manifest declares, each `org.godotengine.plugin.v2.<name>` meta-data
 * entry, as the plugin's name and its class.
 */
export function godotPlugins(manifest: ManifestTree): Map<string, string> {
  const plugins = new Map<string, string>()
  for (const meta of manifestElements(manifest, 'meta-data')) {
    const name = meta.attributes['android:name']
    if (name?.startsWith(GODOT_PLUGIN_PREFIX)) {
      plugins.set(name.slice(GODOT_PLUGIN_PREFIX.length), meta.attributes['android:value'] ?? '')
    }
  }
  return plugins
}

/** Returns the system libraries `<uses-native-library>` names. `android:required` is true unless false. */
export function declaredNativeLibraries(
  manifest: ManifestTree,
): { name: string; required: boolean }[] {
  return manifestElements(manifest, 'uses-native-library').flatMap(element => {
    const name = element.attributes['android:name']
    if (name === undefined) return []
    return [{ name, required: element.attributes['android:required'] !== 'false' }]
  })
}

const ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
])

/**
 * Reads the elements and attributes of an XML document. It skips the declaration, comments,
 * processing instructions, CDATA, a doctype and text, which a manifest's checks don't read.
 */
class XmlReader {
  #text: string
  #at = 0

  constructor(text: string) {
    this.#text = text
  }

  readDocument(): ManifestTree | null {
    const stack: { element: ManifestTree; namespaces: Map<string, string> }[] = []
    let root: ManifestTree | null = null
    while (this.#at < this.#text.length) {
      const next = this.#text.indexOf('<', this.#at)
      if (next === -1) break
      this.#at = next
      if (this.#skip('<!--', '-->') || this.#skip('<?', '?>') || this.#skip('<![CDATA[', ']]>')) {
        continue
      }
      if (this.#skip('<!', '>')) continue
      if (this.#text.startsWith('</', this.#at)) {
        const end = this.#text.indexOf('>', this.#at)
        if (end === -1) throw this.#error('an unclosed end tag')
        stack.pop()
        this.#at = end + 1
        continue
      }
      const parent = stack.at(-1)
      const { name, attributes, selfClosing } = this.#readStartTag()
      const namespaces = new Map(parent?.namespaces ?? [])
      for (const [key, value] of attributes) {
        if (key.startsWith('xmlns:')) namespaces.set(key.slice('xmlns:'.length), value)
      }
      const element: ManifestTree = { name, attributes: {}, children: [] }
      for (const [key, value] of attributes) {
        if (key === 'xmlns' || key.startsWith('xmlns:')) continue
        const colon = key.indexOf(':')
        const prefix = colon === -1 ? null : key.slice(0, colon)
        const named =
          prefix !== null && namespaces.get(prefix) === ANDROID_NAMESPACE
            ? `android:${key.slice(colon + 1)}`
            : key
        element.attributes[named] = value
      }
      if (parent !== undefined) parent.element.children.push(element)
      else if (root === null) root = element
      if (!selfClosing) stack.push({ element, namespaces })
    }
    return root
  }

  #skip(start: string, end: string): boolean {
    if (!this.#text.startsWith(start, this.#at)) return false
    const found = this.#text.indexOf(end, this.#at + start.length)
    if (found === -1) throw this.#error(`an unclosed ${start}`)
    this.#at = found + end.length
    return true
  }

  #readStartTag(): { name: string; attributes: [string, string][]; selfClosing: boolean } {
    const tag = /^<([^\s/>]+)/.exec(this.#text.slice(this.#at, this.#at + 200))
    if (tag === null) throw this.#error('a tag without a name')
    this.#at += tag[0].length
    const attributes: [string, string][] = []
    const pattern = /\s*(?:([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')|(\/?>))/y
    for (;;) {
      pattern.lastIndex = this.#at
      const found = pattern.exec(this.#text)
      if (found === null) throw this.#error(`a malformed <${tag[1]}> tag`)
      this.#at = pattern.lastIndex
      if (found[4] !== undefined) {
        return { name: tag[1] ?? '', attributes, selfClosing: found[4] === '/>' }
      }
      attributes.push([found[1] ?? '', decodeEntities(found[2] ?? found[3] ?? '')])
    }
  }

  #error(what: string): Error {
    const line = this.#text.slice(0, this.#at).split('\n').length
    return new Error(`AndroidManifest.xml has ${what} on line ${line}`)
  }
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, entity: string) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
    if (entity.startsWith('#')) return String.fromCodePoint(Number(entity.slice(1)))
    return ENTITIES.get(entity) ?? whole
  })
}
