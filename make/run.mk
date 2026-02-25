REPO ?= .
TARGETS ?= .
EXT ?= .ts,.tsx,.js,.jsx,.mjs,.cjs
IGNORE ?= node_modules,dist,.git
EXCLUDE_TESTS ?= 1
LIST_TESTS ?= 0
CONCURRENCY ?= 1
DRY_RUN ?= 0
FAIL_FAST ?= 0
AI_CMD ?= echo "Set AI_CMD to your AI CLI command for {relpath}"

.PHONY: run dry-run list-tests

run:
	REPO_ROOT="$(REPO)" \
	TARGETS="$(TARGETS)" \
	EXT="$(EXT)" \
	IGNORE="$(IGNORE)" \
	EXCLUDE_TESTS="$(EXCLUDE_TESTS)" \
	LIST_TESTS="$(LIST_TESTS)" \
	CONCURRENCY="$(CONCURRENCY)" \
	DRY_RUN="$(DRY_RUN)" \
	FAIL_FAST="$(FAIL_FAST)" \
	AI_CMD="$(AI_CMD)" \
	$(NPM) run process --silent

dry-run:
	$(MAKE) run DRY_RUN=1

list-tests:
	REPO_ROOT="$(REPO)" \
	TARGETS="$(TARGETS)" \
	EXT="$(EXT)" \
	IGNORE="$(IGNORE)" \
	EXCLUDE_TESTS="1" \
	LIST_TESTS="1" \
	$(NPM) run process --silent
