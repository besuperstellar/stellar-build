import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export type FakeAws = {
  /** The folder to put first on PATH. */
  binFolder: string
  /** The folder `aws s3 cp` copies into, by key. */
  bucketFolder: string
  /** Returns each run's arguments, one line per run. */
  calls(): Promise<string[]>
}

/**
 * Writes an `aws` that stands in for the AWS CLI. `cloudformation describe-stacks` prints
 * `responses['stack']`; `s3api list-objects-v2` prints `responses['list']`, or with
 * `--continuation-token <t>` `responses['list-<t>']`; `s3 cp <file> s3://<bucket>/<key>` copies the
 * file into `bucketFolder/<key>`. Every run appends its arguments to a log.
 */
export async function writeFakeAws(
  folder: string,
  responses: Readonly<Record<string, string>>,
): Promise<FakeAws> {
  const binFolder = join(folder, 'bin')
  const bucketFolder = join(folder, 'bucket')
  const responseFolder = join(folder, 'responses')
  const log = join(folder, 'aws-calls.txt')
  await mkdir(binFolder, { recursive: true })
  await mkdir(bucketFolder, { recursive: true })
  await mkdir(responseFolder, { recursive: true })
  for (const [name, text] of Object.entries(responses)) {
    await writeFile(join(responseFolder, `${name}.json`), text)
  }
  await writeFile(log, '')
  await writeFile(
    join(binFolder, 'aws'),
    `#!/bin/sh
echo "$@" >> '${log}'
case "$1 $2" in
  "cloudformation describe-stacks") cat '${responseFolder}/stack.json' ;;
  "s3api list-objects-v2")
    token=""
    previous=""
    for argument in "$@"; do
      if [ "$previous" = "--continuation-token" ]; then token="-$argument"; fi
      previous="$argument"
    done
    cat "${responseFolder}/list$token.json" ;;
  "s3 cp")
    case "$3" in
      s3://*)
        key="\${3#s3://*/}"
        if [ ! -f "${bucketFolder}/$key" ]; then
          echo "missing key $key" >&2
          exit 1
        fi
        mkdir -p "$(dirname "$4")"
        cp "${bucketFolder}/$key" "$4" ;;
      *)
        key="\${4#s3://*/}"
        mkdir -p "$(dirname "${bucketFolder}/$key")"
        cp "$3" "${bucketFolder}/$key" ;;
    esac ;;
  *) echo "unexpected aws $*" >&2; exit 1 ;;
esac
`,
  )
  await chmod(join(binFolder, 'aws'), 0o755)
  return {
    binFolder,
    bucketFolder,
    calls: async () => (await readFile(log, 'utf8')).split('\n').filter(line => line !== ''),
  }
}
