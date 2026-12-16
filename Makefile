BIN := node_modules/.bin
# rust:1.100.1 for linux/amd64. The module's bytes depend on the toolchain, so the image is pinned by digest.
RUST_IMAGE := rust@sha256:df62ac7989cb1de3fe91497ed50fdb5148534baafcb75bdabef0a5f7b965f7a2
READER := native/library-reader
# Mounts target/, which outlives the build, and lets build.sh create its folder there: Docker Desktop can mount a
# folder that was just deleted and recreated on the host as one that doesn't exist.
WASM_BUILD = mkdir -p $(READER)/target && docker run --rm --platform linux/amd64 -v "$(CURDIR)/$(READER):/build:ro" \
	-v "$(CURDIR)/$(READER)/target:/out" $(RUST_IMAGE) sh /build/build.sh $(1)

.PHONY: all check test schemas dist clean wasm wasm-check

all: check test

node_modules/.modules.yaml: package.json pnpm-lock.yaml
	pnpm install --frozen-lockfile
	@touch $@

check: node_modules/.modules.yaml
	$(BIN)/biome check .
	$(BIN)/tsc -p tsconfig.json
	node scripts/generate-schemas.ts --check

test: node_modules/.modules.yaml
	$(BIN)/vitest run

schemas: node_modules/.modules.yaml
	node scripts/generate-schemas.ts

dist: schemas
	rm -rf dist dist-pack
	$(BIN)/tsc -p tsconfig.build.json
	cp $(READER)/THIRD_PARTY_LICENSES.md dist/native-library/
	mkdir -p dist-pack
	npm pack --pack-destination dist-pack

clean:
	rm -rf dist dist-pack

# Writes src/native-library/library-reader-wasm.ts, the reader module as base64, and its THIRD_PARTY_LICENSES.md.
# Needs Docker.
wasm:
	$(call WASM_BUILD,wasm)
	cp $(READER)/target/wasm/library-reader-wasm.ts src/native-library/library-reader-wasm.ts
	cp $(READER)/target/wasm/THIRD_PARTY_LICENSES.md $(READER)/THIRD_PARTY_LICENSES.md

# Builds the module again and fails when library-reader-wasm.ts or THIRD_PARTY_LICENSES.md differs from the
# committed one. Needs Docker.
wasm-check:
	$(call WASM_BUILD,wasm-check)
	cmp $(READER)/target/wasm-check/library-reader-wasm.ts src/native-library/library-reader-wasm.ts || \
		{ echo "library-reader-wasm.ts differs from a fresh build: run make wasm"; exit 1; }
	cmp $(READER)/target/wasm-check/THIRD_PARTY_LICENSES.md $(READER)/THIRD_PARTY_LICENSES.md || \
		{ echo "THIRD_PARTY_LICENSES.md differs from a fresh build: run make wasm"; exit 1; }
