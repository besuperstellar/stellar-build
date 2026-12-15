import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Writes a JDK at `path` that `findAndroidToolchain` accepts: a `release` file naming `version`. */
export async function fakeJdk(path: string, version: string): Promise<string> {
  await mkdir(path, { recursive: true })
  await writeFile(
    join(path, 'release'),
    `IMPLEMENTOR="Eclipse Adoptium"\nJAVA_VERSION="${version}"\n`,
  )
  return path
}

/**
 * Writes an SDK at `path` holding `sdkPackages`, each as the empty file `findAndroidToolchain`
 * checks for: `source.properties` for an NDK, `package.xml` for every other package.
 */
export async function fakeSdk(path: string, sdkPackages: readonly string[]): Promise<string> {
  for (const sdkPackage of sdkPackages) {
    const folder = join(path, ...sdkPackage.split(';'))
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, sdkPackage.startsWith('ndk') ? 'source.properties' : 'package.xml'),
      '',
    )
  }
  return path
}
