TOOL_ROOT ?= $(abspath $(dir $(lastword $(MAKEFILE_LIST)))/..)

REPO ?= .
TARGETS ?= .
EXT ?= .ts,.tsx,.js,.jsx,.mjs,.cjs
IGNORE ?= node_modules,dist,.git
CONCURRENCY ?= 1
FAIL_FAST ?= 0

# Default to Codex non-interactive with consistent model + reasoning effort.
# Keep this in make (vs ~/.codex/config.toml) so the tool is portable.
AI_AGENT_CMD ?= codex exec --full-auto -m gpt-5.3-codex -c model_reasoning_effort=xhigh {prompt}
PROCESS_DRY_RUN ?= 0
ENFORCE_SCOPE ?= 1
INTENT_SCOPE_ALLOW_ADDITIONAL_FILES ?= 0
INTENT_SCOPE_MAX_ADDITIONAL_FILES ?= 3
REF_SCOPE_ALLOW_ADDITIONAL_FILES ?= 1
REF_SCOPE_MAX_ADDITIONAL_FILES ?= 6
REF_SCOPE_MAX_NON_TARGET_LINE_LOSS ?= 30

PROMPT_BASE_FILE ?= $(TOOL_ROOT)/prompts/_base.md
INTENT_PROMPT_FILE ?= $(TOOL_ROOT)/prompts/intent-header.md
INTENT_MAX_ATTEMPTS ?= 3
INTENT_BASELINE_TESTS ?= 0

WORD_LIMIT ?= 600
REF_MAX_ATTEMPTS ?= 4
TEST_CMD ?= make test
REFACTOR_PROMPT_FILE ?= $(TOOL_ROOT)/prompts/refactor-word-limit.md
TEST_OUTPUT_LIMIT_CHARS ?= 20000

.PHONY: intent-headers intent-headers-dry-run refactor-word-limit refactor-word-limit-dry-run

intent-headers:
	REPO_ROOT="$(REPO)" \
	TARGETS="$(TARGETS)" \
	EXT="$(EXT)" \
	IGNORE="$(IGNORE)" \
	FAIL_FAST="$(FAIL_FAST)" \
	TEST_CMD="$(TEST_CMD)" \
	TEST_OUTPUT_LIMIT_CHARS="$(TEST_OUTPUT_LIMIT_CHARS)" \
	AI_AGENT_CMD="$(AI_AGENT_CMD)" \
	PROMPT_BASE_FILE="$(PROMPT_BASE_FILE)" \
	INTENT_PROMPT_FILE="$(INTENT_PROMPT_FILE)" \
	INTENT_MAX_ATTEMPTS="$(INTENT_MAX_ATTEMPTS)" \
	INTENT_BASELINE_TESTS="$(INTENT_BASELINE_TESTS)" \
	ENFORCE_SCOPE="$(ENFORCE_SCOPE)" \
	SCOPE_ALLOW_ADDITIONAL_FILES="$(INTENT_SCOPE_ALLOW_ADDITIONAL_FILES)" \
	SCOPE_MAX_ADDITIONAL_FILES="$(INTENT_SCOPE_MAX_ADDITIONAL_FILES)" \
	PROCESS_DRY_RUN="$(PROCESS_DRY_RUN)" \
	$(NPM) run process:intent-headers --silent

intent-headers-dry-run:
	$(MAKE) intent-headers PROCESS_DRY_RUN=1

refactor-word-limit:
	REPO_ROOT="$(REPO)" \
	TARGETS="$(TARGETS)" \
	EXT="$(EXT)" \
	IGNORE="$(IGNORE)" \
	WORD_LIMIT="$(WORD_LIMIT)" \
	REF_MAX_ATTEMPTS="$(REF_MAX_ATTEMPTS)" \
	TEST_CMD="$(TEST_CMD)" \
	TEST_OUTPUT_LIMIT_CHARS="$(TEST_OUTPUT_LIMIT_CHARS)" \
	AI_AGENT_CMD="$(AI_AGENT_CMD)" \
	PROMPT_BASE_FILE="$(PROMPT_BASE_FILE)" \
	REFACTOR_PROMPT_FILE="$(REFACTOR_PROMPT_FILE)" \
	ENFORCE_SCOPE="$(ENFORCE_SCOPE)" \
	SCOPE_ALLOW_ADDITIONAL_FILES="$(REF_SCOPE_ALLOW_ADDITIONAL_FILES)" \
	SCOPE_MAX_ADDITIONAL_FILES="$(REF_SCOPE_MAX_ADDITIONAL_FILES)" \
	SCOPE_MAX_NON_TARGET_LINE_LOSS="$(REF_SCOPE_MAX_NON_TARGET_LINE_LOSS)" \
	PROCESS_DRY_RUN="$(PROCESS_DRY_RUN)" \
	$(NPM) run process:refactor-word-limit --silent

refactor-word-limit-dry-run:
	$(MAKE) refactor-word-limit PROCESS_DRY_RUN=1
