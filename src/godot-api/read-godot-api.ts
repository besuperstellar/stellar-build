import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describeError } from '../errors.ts'
import { type ExtensionApi, parseExtensionApi } from './extension-api.ts'
import { type GdextensionInterface, parseGdextensionInterface } from './gdextension-interface.ts'

/** The file `godot --dump-extension-api` writes into its working folder. */
export const EXTENSION_API_FILE = 'extension_api.json'
/** The file `godot --dump-gdextension-interface-json` writes into its working folder. */
export const GDEXTENSION_INTERFACE_FILE = 'gdextension_interface.json'

export type GodotApi = { extensionApi: ExtensionApi; gdextensionInterface: GdextensionInterface }

/** Reads and parses both files of an API folder, returning both or every problem of each. */
export async function readGodotApi(folder: string): Promise<GodotApi | { problems: string[] }> {
  const extensionApi = await readAndParse(join(folder, EXTENSION_API_FILE), parseExtensionApi)
  const gdextensionInterface = await readAndParse(
    join(folder, GDEXTENSION_INTERFACE_FILE),
    parseGdextensionInterface,
  )
  if ('problems' in extensionApi || 'problems' in gdextensionInterface) {
    return {
      problems: [
        ...('problems' in extensionApi ? extensionApi.problems : []),
        ...('problems' in gdextensionInterface ? gdextensionInterface.problems : []),
      ],
    }
  }
  return { extensionApi, gdextensionInterface }
}

async function readAndParse<T extends object>(
  path: string,
  parse: (text: string) => T | { problems: string[] },
): Promise<T | { problems: string[] }> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    return { problems: [`${path}: ${describeError(error)}`] }
  }
  const parsed = parse(text)
  return 'problems' in parsed
    ? { problems: parsed.problems.map(problem => `${path}: ${problem}`) }
    : parsed
}
