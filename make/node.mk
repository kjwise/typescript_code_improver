NPM ?= npm

.PHONY: install build test validate clean

install:
	$(NPM) install

build:
	$(NPM) run build

test: build
	$(NPM) test

validate: test
	REPO_ROOT="$(CURDIR)" \
	TARGETS="src" \
	EXT=".ts" \
	IGNORE="node_modules,dist,.git" \
	EXCLUDE_TESTS="1" \
	LIST_TESTS="0" \
	CONCURRENCY="1" \
	DRY_RUN="1" \
	FAIL_FAST="1" \
	AI_CMD="echo {relpath}" \
	$(NPM) run process --silent
	REPO_ROOT="$(CURDIR)" \
	TARGETS="src" \
	EXT=".ts" \
	IGNORE="node_modules,dist,.git" \
	FAIL_FAST="1" \
	TEST_CMD="true" \
	TEST_OUTPUT_LIMIT_CHARS="20000" \
	AI_AGENT_CMD="echo {prompt}" \
	PROMPT_BASE_FILE="$(CURDIR)/prompts/_base.md" \
	INTENT_PROMPT_FILE="$(CURDIR)/prompts/intent-header.md" \
	INTENT_MAX_ATTEMPTS="1" \
	INTENT_BASELINE_TESTS="0" \
	ENFORCE_SCOPE="1" \
	SCOPE_ALLOW_ADDITIONAL_FILES="0" \
	SCOPE_MAX_ADDITIONAL_FILES="3" \
	PROCESS_DRY_RUN="1" \
	$(NPM) run process:intent-headers --silent
	REPO_ROOT="$(CURDIR)" \
	TARGETS="src" \
	EXT=".ts" \
	IGNORE="node_modules,dist,.git" \
	WORD_LIMIT="1" \
	REF_MAX_ATTEMPTS="1" \
	TEST_CMD="true" \
	TEST_OUTPUT_LIMIT_CHARS="20000" \
	AI_AGENT_CMD="echo {prompt}" \
	PROMPT_BASE_FILE="$(CURDIR)/prompts/_base.md" \
	REFACTOR_PROMPT_FILE="$(CURDIR)/prompts/refactor-word-limit.md" \
	ENFORCE_SCOPE="1" \
	SCOPE_ALLOW_ADDITIONAL_FILES="1" \
	SCOPE_MAX_ADDITIONAL_FILES="6" \
	PROCESS_DRY_RUN="1" \
	$(NPM) run process:refactor-word-limit --silent
	REPO_ROOT="$(CURDIR)" \
	TARGETS="src" \
	EXT=".ts" \
	IGNORE="node_modules,dist,.git" \
	FAIL_FAST="1" \
	COV_MAX_ATTEMPTS="1" \
	COVERAGE_CMD="true" \
	COVERAGE_SUMMARY_FILE="coverage/coverage-summary.json" \
	COVERAGE_TARGET_PCT="1" \
	COVERAGE_MIN_DELTA="0.1" \
	COV_SCOPE_MAX_TEST_FILES="12" \
	COV_SCOPE_ALLOW_FILES="" \
	COVERAGE_OUTPUT_LIMIT_CHARS="20000" \
	AI_AGENT_CMD="echo {prompt}" \
	COVERAGE_PROMPT_FILE="$(CURDIR)/prompts/increase-coverage.md" \
	ENFORCE_SCOPE="1" \
	PROCESS_DRY_RUN="1" \
	$(NPM) run process:increase-coverage --silent

clean:
	$(NPM) run clean
