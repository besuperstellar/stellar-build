import { isAbsolute, join } from 'node:path'
import { EXTENSION_API_FILE } from './read-godot-api.ts'

/**
 * Returns the flags that make godot-cpp's CMake read the API from `apiFolder` instead of the copies
 * bundled with godot-cpp. `apiFolder` must be absolute: CMake resolves a relative one against the
 * folder it runs in, which needn't be the folder the path was written for.
 */
export function godotCppCmakeArguments(apiFolder: string): string[] {
  if (!isAbsolute(apiFolder)) throw new Error(`${apiFolder} isn't an absolute path`)
  return [
    `-DGODOTCPP_CUSTOM_API_FILE=${join(apiFolder, EXTENSION_API_FILE)}`,
    `-DGODOTCPP_GDEXTENSION_DIR=${apiFolder}`,
  ]
}
