import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'

export type DebugKeystore = { path: string; alias: string; password: string }

/**
 * Returns the keystore Godot's Android export signs debug builds with:
 * `GODOT_ANDROID_KEYSTORE_DEBUG_PATH`, `_USER` and `_PASSWORD`, which Godot's export also reads
 * first, else `~/.android/debug.keystore` with the alias and password Android's tools give it.
 */
export function debugKeystore(env: NodeJS.ProcessEnv, home: string): DebugKeystore {
  return {
    path: env.GODOT_ANDROID_KEYSTORE_DEBUG_PATH || join(home, '.android/debug.keystore'),
    alias: env.GODOT_ANDROID_KEYSTORE_DEBUG_USER || 'androiddebugkey',
    password: env.GODOT_ANDROID_KEYSTORE_DEBUG_PASSWORD || 'android',
  }
}

/** Returns the `keytool` arguments that create a debug keystore, as Android's tools make one. */
export function debugKeystoreArguments(keystore: DebugKeystore): string[] {
  return [
    '-genkeypair',
    '-noprompt',
    '-keystore',
    keystore.path,
    '-storetype',
    'PKCS12',
    '-alias',
    keystore.alias,
    '-storepass',
    keystore.password,
    '-keypass',
    keystore.password,
    '-keyalg',
    'RSA',
    '-keysize',
    '2048',
    '-validity',
    '10000',
    '-dname',
    'CN=Android Debug,O=Android,C=US',
  ]
}

/** Creates a debug keystore with the JDK's `keytool`. Returns the problem, or null. */
export async function createDebugKeystore(
  javaHome: string,
  keystore: DebugKeystore,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  await mkdir(dirname(keystore.path), { recursive: true })
  const keytool = join(javaHome, 'bin/keytool')
  const toolEnv = {
    ...env,
    JAVA_HOME: javaHome,
    PATH: [join(javaHome, 'bin'), env.PATH ?? ''].filter(part => part !== '').join(delimiter),
  }
  return new Promise(resolve => {
    execFile(
      keytool,
      debugKeystoreArguments(keystore),
      { env: toolEnv, timeout: 120_000 },
      (error, _stdout, stderr) => {
        resolve(error === null ? null : `${keytool} failed: ${stderr.trim() || error.message}`)
      },
    )
  })
}
