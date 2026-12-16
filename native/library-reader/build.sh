#!/bin/sh
# Builds library-reader.wasm and THIRD_PARTY_LICENSES.md into /out/<folder>. The Makefile's wasm targets run it in
# the pinned rust image, with this crate at /build, so the paths remapped below are the same on every machine.
set -eu
out=/out/$1
rm -rf "$out"
mkdir -p "$out"
cd /build
rustup target add wasm32-unknown-unknown >/dev/null 2>&1
sysroot=$(rustc --print sysroot)
# Panic locations keep source paths even with panic = "abort" and strip, so each source root is remapped.
export RUSTFLAGS="--remap-path-prefix=/build=/library-reader --remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$sysroot=/rust"
export CARGO_TARGET_DIR=/tmp/target
cargo build --locked --release --target wasm32-unknown-unknown --quiet
cp /tmp/target/wasm32-unknown-unknown/release/library_reader.wasm "$out/library-reader.wasm"
sh /build/licenses.sh > "$out/THIRD_PARTY_LICENSES.md"
