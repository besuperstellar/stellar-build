# Archive fixtures

Each archive was made on macOS from a folder `tree/` holding `README.txt` (`read me\n`), `bin/tool` (mode
0755), `docs/numbers.txt` (`seq 1 2000`), the empty folder `docs/empty/`, and the symlink
`docs/readme-link -> ../README.txt`.

| File | Made with |
| --- | --- |
| `info-zip.zip` | `zip -r -y -X info-zip.zip tree` (Info-ZIP 3.0) |
| `ditto.zip` | `ditto -c -k --norsrc --noextattr --noqtn --keepParent tree ditto.zip`; its deflated entries have data descriptors |
| `zip64.zip` | `zip -fz -X zip64.zip README.txt`, run in `tree/`: a ZIP64 extra field, end record and locator |
| `encrypted.zip` | `zip -X -P secret encrypted.zip README.txt`, run in `tree/` |
| `python-zipfile.zip` | Python's `zipfile`: the folder entry `folder/`, the stored `folder/stored.txt` (`stored bytes\n`) and the deflated `folder/deflated.txt` (`deflated line\n` 200 times) |
| `dot-dot.zip`, `absolute.zip`, `backslash.zip` | Python's `zipfile`, one entry each: `../evil.txt`, `/evil.txt`, `folder\evil.txt` |
| `zipaligned.apk` | Python's `zipfile` (a deflated `AndroidManifest.xml` and a stored `lib/arm64-v8a/libexample.so`, `bytes(range(256)) * 64`), then `zipalign -P 16 -f 4` from build-tools 36.0.0 |
| `one-top-folder.tar.gz` | `bsdtar --format pax -czf one-top-folder.tar.gz tree`, with `COPYFILE_DISABLE=1` |
| `no-top-folder.tar.gz`, `no-top-folder.zip` | `bsdtar --format pax -czf` and `zip -X`, of `a.txt` (`a\n`) and `b.txt` (`b\n`) |
| `pax.tar.gz`, `gnu.tar.gz` | `bsdtar --format pax` and `bsdtar --format gnutar`, with `COPYFILE_DISABLE=1`, of `tree/` plus `hard-link.txt`, a hard link to `README.txt`, a file with a 120-character name, `aaa…/bbb…/deep.txt` (60 characters each), and the symlink `long-link` to that file |

`pax.tar.gz` holds pax `x` headers with `path` and `linkpath`. `gnu.tar.gz` holds GNU `L` and `K` long names.
The tests themselves build the tar files that hold a base-256 size, a pax `g` header, or paths that leave the
destination.
