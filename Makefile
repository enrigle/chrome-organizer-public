.PHONY: build test lint install-host
build:
	npm ci --silent && $(MAKE) -s lint && echo "Build succeeded"
test:
	npm test
lint:
	@for f in host/*.mjs test/*.mjs extension/*.js; do node --check $$f || exit 1; done && echo "Lint clean (node --check)"
install-host:
	node host/install.mjs
