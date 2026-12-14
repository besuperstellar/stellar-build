import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildZip } from './zip-builder.ts'

const fixtures = join(import.meta.dirname, '../fixtures')

/**
 * Writes `fixture.apk` and `fixture.aar` into `folder`, and an `aapt2` that prints the APK
 * manifest's xmltree from `test/fixtures/android/xmltree.txt` and records its arguments in
 * `aapt2-arguments.txt`.
 *
 * The APK holds both dex fixtures; `lib/arm64-v8a/libaligned.so` (16 KB-aligned segments) and
 * `lib/arm64-v8a/libsmall.so` (4 KB-aligned segments), each stored with its data at 16384;
 * the deflated `lib/x86_64/libdeflated.so` (16 KB-aligned); and `assets/model.task`. The `.aar`
 * holds the plain manifest, a `classes.jar` with `com/example/Probe.class`, and
 * `jni/arm64-v8a/libaligned.so` stored at an offset that isn't a multiple of 16384.
 */
export async function writeAndroidPackages(
  folder: string,
): Promise<{ apk: string; aar: string; aapt2: string }> {
  await mkdir(folder, { recursive: true })
  const aligned = await readFile(join(fixtures, 'native-libraries/elf-aarch64.so'))
  const small = await readFile(join(fixtures, 'native-libraries/elf-x86_64.so'))
  const apk = buildZip([
    { name: 'AndroidManifest.xml', content: 'binary manifest' },
    { name: 'classes.dex', content: await readFile(join(fixtures, 'android/classes.dex')) },
    { name: 'classes2.dex', content: await readFile(join(fixtures, 'android/classes2.dex')) },
    { name: 'lib/arm64-v8a/libaligned.so', content: aligned, stored: true, alignDataTo: 16384 },
    { name: 'lib/arm64-v8a/libsmall.so', content: small, stored: true, alignDataTo: 16384 },
    { name: 'lib/x86_64/libdeflated.so', content: aligned },
    { name: 'assets/model.task', content: 'model' },
  ])
  const jar = buildZip([
    { name: 'META-INF/MANIFEST.MF', content: 'Manifest-Version: 1.0\n' },
    { name: 'com/example/Probe.class', content: 'class bytes' },
  ])
  const aar = buildZip([
    {
      name: 'AndroidManifest.xml',
      content: await readFile(join(fixtures, 'android/AndroidManifest.xml')),
    },
    { name: 'classes.jar', content: jar },
    { name: 'R.txt', content: '' },
    { name: 'jni/arm64-v8a/libaligned.so', content: aligned, stored: true, alignDataTo: 4 },
  ])
  const paths = {
    apk: join(folder, 'fixture.apk'),
    aar: join(folder, 'fixture.aar'),
    aapt2: join(folder, 'aapt2'),
  }
  await writeFile(paths.apk, apk)
  await writeFile(paths.aar, aar)
  await writeFile(
    paths.aapt2,
    `#!/bin/sh
echo "$@" > '${join(folder, 'aapt2-arguments.txt')}'
cat '${join(fixtures, 'android/xmltree.txt')}'
`,
  )
  await chmod(paths.aapt2, 0o755)
  return paths
}
