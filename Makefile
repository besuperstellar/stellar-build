BIN := node_modules/.bin

.PHONY: all check test schemas dist clean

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
	mkdir -p dist-pack
	npm pack --pack-destination dist-pack

clean:
	rm -rf dist dist-pack
