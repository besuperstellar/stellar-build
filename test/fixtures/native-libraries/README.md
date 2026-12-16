# Native library fixtures

Each library but `elf-cxx-x86_64.so` was built on macOS arm64 from the sources in `source/`, with zig 0.17.0,
Apple clang 21 and `lipo`. `elf-cxx-x86_64.so` needs g++: clang and zig don't give a symbol `STB_GNU_UNIQUE`
binding.

| File | Made with |
| --- | --- |
| `elf-x86_64.so` | `zig cc -target x86_64-linux-gnu.2.38 -shared -fPIC -O1 -s -fstack-protector-all -o elf-x86_64.so source/elf.c libstdc++.so.6` |
| `elf-aarch64.so` | the same with `-target aarch64-linux-gnu.2.38` and `-Wl,-z,max-page-size=16384` |
| `mach-o-arm64.dylib` | `clang -arch arm64 -dynamiclib -O1 -mmacosx-version-min=12.0 -o mach-o-arm64.dylib source/mach-o.c` |
| `mach-o-x86_64.dylib` | `clang -arch x86_64 -dynamiclib -O1 -mmacosx-version-min=10.13 -o mach-o-x86_64.dylib source/mach-o.c` |
| `mach-o-universal.dylib` | `lipo -create mach-o-arm64.dylib mach-o-x86_64.dylib -output mach-o-universal.dylib`, which puts x86_64 first |
| `mach-o-universal-64.dylib` | the same with `lipo -create -fat64` |
| `java.class` | `javac --release 8` of `source/Example.java` |
| `elf-cxx-x86_64.so` | in `ubuntu:24.04` (linux/amd64), with g++ 13.3.0 (`g++` package `4:13.2.0-7ubuntu1`): `g++ -shared -fPIC -O1 -s -o elf-cxx-x86_64.so source/cxx.cpp` |
| `elf-cxx-x86_64.so.nm` | in the same container: `nm -D --defined-only elf-cxx-x86_64.so` |

`libstdc++.so.6` is a library built for each target from `source/fake-libstdc++.c` with
`zig cc -target <target> -shared -fPIC -O1 -s -Wl,-soname,libstdc++.so.6 -Wl,--version-script=source/fake-libstdc++.map`.
Linking against it gives each ELF fixture the version needs `GLIBCXX_3.4.30`, `CXXABI_1.3` and `GLIBC_PRIVATE`.

What each fixture holds:

- `elf-x86_64.so` needs `GLIBC_2.2.5`, `GLIBC_2.4` and `GLIBC_2.38` from `libc.so.6`. Its `PT_LOAD` segments
  are 4096-aligned.
- `elf-aarch64.so` needs `GLIBC_2.17` from `libc.so.6` and from `ld-linux-aarch64.so.1`, and `GLIBC_2.38` from
  `libc.so.6`. Its `PT_LOAD` segments are 16384-aligned.
- Both ELF fixtures export `stellar_exported`, `stellar_copy` and the weak `stellar_weak`. `stellar_hidden` is
  hidden and `stellar_local` is static, so neither is exported.
- `mach-o-arm64.dylib` has `LC_BUILD_VERSION` with `minos` 12.0 and `LC_DYLD_EXPORTS_TRIE`.
- `mach-o-x86_64.dylib` has `LC_VERSION_MIN_MACOSX` 10.13 and `LC_DYLD_INFO_ONLY`, without an exports trie.
- Both Mach-O fixtures export `_stellar_exported`, `_stellar_sum` and `_stellar_weak`.
- `mach-o-universal.dylib` starts with `FAT_MAGIC` and `mach-o-universal-64.dylib` with `FAT_MAGIC_64`.
- `java.class` starts with `0xcafebabe`, like a universal Mach-O, followed by the class file version 52.0.
- `mach-o-x86_64.dylib`'s exports trie is in `LC_DYLD_INFO_ONLY`, and names the same three symbols as its `LC_SYMTAB`.
- `elf-cxx-x86_64.so` exports `stellar_count` and `stellar_names`; `stellar_counter`'s static, with `STB_GNU_UNIQUE`
  binding (`nm` type `u`); and one weak `std::vector<std::string>` member (`W`). It links libstdc++ dynamically.

`reader-output/` holds what `library-reader.wasm` reports for each library, before any rule applies. Vitest writes
those files (`vitest run src/native-library/library-reader.test.ts -u`), and a change to them is reviewed in the diff:
a reader that replaces the object crate must report the same.
