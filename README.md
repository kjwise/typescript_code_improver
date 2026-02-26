# ts_code_improver

Make-driven scaffolding for iterating over TypeScript/Node codebases and running an AI CLI command per matched file.

## What this first iteration does

- Uses `make` with command definitions under `make/`.
- Accepts a list of files/directories as targets.
- Recursively discovers matching files from target directories.
- Excludes test files/directories by default so AI edits only touch production code.
- Can list the exact test-file set that default mode skips.
- Includes standardized process targets for intent headers, word-limit refactors, and coverage-increase loops.
- Runs an AI CLI command template once per file.
- Supports dry-run, concurrency, and fail-fast modes.

## Project layout

- `Makefile`
- `make/help.mk`
- `make/node.mk`
- `make/run.mk`
- `src/` TypeScript CLI implementation

## Quick start

```bash
make install
make dry-run AI_CMD='echo "Would process {relpath}"' TARGETS='src'
```

Then run a real command template:

```bash
make run \
  AI_CMD='codex exec "Review and improve this file: {path}"' \
  TARGETS='src' \
  EXT='.ts,.tsx' \
  CONCURRENCY=2
```

## Command template placeholders

- `{path}` absolute file path
- `{relpath}` file path relative to current working directory
- `{dir}` absolute directory path
- `{name}` file name with extension
- `{stem}` file name without extension
- `{ext}` extension (for example `.ts`)

These are also exposed as environment variables for each child process:

- `AI_FILE_PATH`
- `AI_FILE_RELPATH`
- `AI_FILE_DIR`
- `AI_FILE_NAME`
- `AI_FILE_STEM`
- `AI_FILE_EXT`

## Make targets

- `make help`
- `make install`
- `make build`
- `make test`
- `make validate`
- `make run`
- `make dry-run`
- `make list-tests`
- `make intent-headers`
- `make intent-headers-dry-run`
- `make refactor-word-limit`
- `make refactor-word-limit-dry-run`
- `make increase-coverage`
- `make increase-coverage-dry-run`
- `make clean`

## Effective enforcement model

- Sensors: test results, coverage deltas, header validation, scope checks, and idempotence checks gate every accepted edit.
- Bounded effectors: each attempt is constrained to a narrow target scope; off-target or non-improving edits are rolled back.
- Deterministic acceptance: an edit is kept only when objective checks pass (for example, tests pass, coverage increases, scope is respected).
- Recovery first: failed attempts restore baseline content and continue per configured retry/`FAIL_FAST` policy.
- Optional deterministic commit boundaries: `AUTO_COMMIT_PER_FILE=1` commits each successful refactor step with stable commit messages.

## Variables for `make run`

- `TARGETS` default `.` (comma-separated files/directories)
- `EXT` default `.ts,.tsx,.js,.jsx,.mjs,.cjs`
- `IGNORE` default `node_modules,dist,.git`
- `EXCLUDE_TESTS` default `1` (set `0` to include tests)
- `CONCURRENCY` default `1`
- `DRY_RUN` default `0`
- `FAIL_FAST` default `0`
- `AI_CMD` command template (required unless passed via CLI `--command`)
- `AI_AGENT_CMD` agent command template for standardized processes (default `codex exec --full-auto -m gpt-5.3-codex -c model_reasoning_effort=xhigh {prompt}`)
- `PROCESS_DRY_RUN` default `0` for standardized processes
- `ENFORCE_SCOPE` default `1` (when git is available, block off-target edits and auto-restore unauthorized paths)
- `INTENT_SCOPE_ALLOW_ADDITIONAL_FILES` default `0` (intent flow: allow bounded sibling-file edits)
- `INTENT_SCOPE_MAX_ADDITIONAL_FILES` default `3` (intent flow: sibling-file budget per attempt)
- `REF_SCOPE_ALLOW_ADDITIONAL_FILES` default `1` (refactor flow: allow bounded sibling-file edits)
- `REF_SCOPE_MAX_ADDITIONAL_FILES` default `6` (refactor flow: sibling-file budget per attempt)
- `REF_SCOPE_MAX_NON_TARGET_LINE_LOSS` default `30` (refactor flow: allowed total line-loss across non-target sibling edits for one target file)
- `AUTO_COMMIT_PER_FILE` default `0` (refactor flow: when `1`, commit each successful target-file refactor immediately)
- `PRE_REFACTOR_DEAD_CODE` default `off` (refactor flow: set `safe` to run deterministic dead-code cleanup before refactor attempts)
- `INTENT_PROMPT_FILE` default `prompts/intent-header.md`
- `INTENT_MAX_ATTEMPTS` default `3`
- `INTENT_BASELINE_TESTS` default `0` (set `1` to run tests once before any edits)
- `PROMPT_BASE_FILE` default `prompts/_base.md`
- `WORD_LIMIT` default `600`
- `REF_MAX_ATTEMPTS` default `4`
- `TEST_CMD` default `make test`
- `TEST_OUTPUT_LIMIT_CHARS` default `20000`
- `REFACTOR_PROMPT_FILE` default `prompts/refactor-word-limit.md`
- `COVERAGE_CMD` default `node --test --experimental-test-coverage tests/*.test.js`
- `COVERAGE_SUMMARY_FILE` default `coverage/coverage-summary.json`
- `COV_MAX_ATTEMPTS` default `4`
- `COVERAGE_TARGET_PCT` default `80`
- `COVERAGE_MIN_DELTA` default `0.1`
- `COV_SCOPE_MAX_TEST_FILES` default `12` (max test files touched per attempt)
- `COV_SCOPE_ALLOW_FILES` default empty (comma-separated non-test artifact paths allowed during coverage loop; configured `COVERAGE_SUMMARY_FILE` is always allowed)
- `COVERAGE_PROMPT_FILE` default `prompts/increase-coverage.md`
- `COVERAGE_OUTPUT_LIMIT_CHARS` default `20000`

## Direct CLI usage

```bash
npm run process -- --targets src --ext .ts,.tsx --command 'echo {relpath}' --dry-run
```

Include tests intentionally:

```bash
make run EXCLUDE_TESTS=0 AI_CMD='echo {relpath}' TARGETS='src,tests'
```

Or via CLI:

```bash
npm run process -- --targets src,tests --include-tests --command 'echo {relpath}' --dry-run
```

List the exact test files skipped by default:

```bash
make list-tests TARGETS='src,tests' EXT='.ts,.tsx,.js,.jsx'
```

Or via CLI:

```bash
npm run process -- --targets src,tests --ext .ts,.tsx --list-tests
```

## Standardized process: intent headers

Goal: for each production source file, AI writes or updates a concise header documenting intent, purpose, and mappings.

Example:

```bash
make intent-headers \
  REPO='.' \
  TARGETS='src' \
  EXT='.ts,.tsx,.js,.jsx' \
  TEST_CMD='make test' \
  INTENT_BASELINE_TESTS=0 \
  AI_AGENT_CMD='codex exec --full-auto -m gpt-5.3-codex -c model_reasoning_effort=xhigh {prompt}'
```

Dry-run:

```bash
make intent-headers-dry-run TARGETS='src'
```

Safety:
- If an AI attempt fails command execution, header validation, or tests, that attempt's file edit is rolled back before the next attempt.
- If a file still fails after max attempts, the tool leaves the file at the last known-good content.
- When git metadata is available and `ENFORCE_SCOPE=1`, off-target file edits are automatically reverted.
- When `INTENT_SCOPE_ALLOW_ADDITIONAL_FILES=1`, scope guard can allow same-directory production siblings up to `INTENT_SCOPE_MAX_ADDITIONAL_FILES` per attempt (tests remain blocked).

## Standardized process: deterministic word-limit refactor

Goal: identify production files above `WORD_LIMIT`, ask AI to refactor them toward thin wrappers, and after each edited file run tests while enforcing that test files remain unchanged.

Behavior:
- Uses deterministic word counting regex: `[A-Za-z0-9_]+`
- Processes only production files (same test exclusion rules)
- Runs `TEST_CMD` after each edited file
- Detects test-file drift and restores tests to baseline if AI changed them
- Rolls back per-attempt file edits when AI command/tests/drift checks fail
- Leaves each file at the last known-good content if attempts are exhausted
- When git metadata is available and `ENFORCE_SCOPE=1`, blocks and reverts off-target edits
- When `REF_SCOPE_ALLOW_ADDITIONAL_FILES=1`, scope guard can allow same-directory production siblings up to `REF_SCOPE_MAX_ADDITIONAL_FILES` per attempt (tests remain blocked)
- Even when sibling edits are allowed, non-target files can only lose up to `REF_SCOPE_MAX_NON_TARGET_LINE_LOSS` total lines per target-file run; larger shrink is treated as off-target and rolled back
- Accepted in-scope edits advance the scope baseline so multi-file runs remain valid
- When `PRE_REFACTOR_DEAD_CODE=safe`, a deterministic TypeScript dead-code prepass runs first (unused imports + safe unused local declarations), then validates, and enforces idempotence (a second preview pass must produce no edits)
- When `AUTO_COMMIT_PER_FILE=1`, each successful refactor attempt auto-commits only that attempt's in-scope changed paths using a deterministic message (`refactor(word-limit): <relpath> <before>-><after>`)
- Retries per file up to `REF_MAX_ATTEMPTS`

Validate the tooling itself:

```bash
make test
make validate
```

Example:

```bash
make refactor-word-limit \
  REPO='.' \
  TARGETS='src' \
  EXT='.ts,.tsx' \
  WORD_LIMIT=450 \
  REF_MAX_ATTEMPTS=5 \
  TEST_CMD='make test' \
  AI_AGENT_CMD='codex exec --full-auto -m gpt-5.3-codex -c model_reasoning_effort=xhigh {prompt}'
```

## Standardized process: increase coverage (tests-only edits)

Goal: improve production-file line coverage for selected targets by editing test files only.

Behavior:
- Selects production files under `TARGETS` that are below `COVERAGE_TARGET_PCT`
- If all selected files already meet `COVERAGE_TARGET_PCT`, picks the single lowest-coverage file below `100%` for one opportunistic increase run
- Runs iterative per-file AI attempts (`COV_MAX_ATTEMPTS`)
- Non-dry-run requires `ENFORCE_SCOPE=1` and an available git scope guard
- Allows test-file edits plus explicit coverage artifacts (`COVERAGE_SUMMARY_FILE` and optional `COV_SCOPE_ALLOW_FILES`)
- Rejects and rolls back attempts that touch no test files (artifact-only edits are not accepted)
- Blocks and rolls back any out-of-allowlist edit attempt
- Runs `COVERAGE_CMD` after each attempt and reads `COVERAGE_SUMMARY_FILE` (or synthesizes one from Node coverage table output)
- Stochastic edit prompts are constrained to file edits only; they must not run test/coverage commands (validator loop runs `COVERAGE_CMD`)
- First attempt prompt receives baseline validator output as coverage context
- Accepts an attempt only when target-file coverage increases by at least `COVERAGE_MIN_DELTA`
- Rolls back attempts that fail coverage checks or do not improve enough

Example:

```bash
make increase-coverage \
  REPO='.' \
  TARGETS='src' \
  EXT='.ts,.tsx' \
  COVERAGE_CMD='npm test -- --coverage --coverageReporters=json-summary' \
  COVERAGE_SUMMARY_FILE='coverage/coverage-summary.json' \
  COVERAGE_TARGET_PCT=95 \
  COV_MAX_ATTEMPTS=4 \
  COVERAGE_MIN_DELTA=0.5 \
  AI_AGENT_CMD='codex exec --full-auto -m gpt-5.3-codex -c model_reasoning_effort=xhigh {prompt}'
```

Dry-run:

```bash
make increase-coverage-dry-run TARGETS='src'
```

## Running Against Another Repo

Run from this tool repo and point `REPO` at the target repo root so `codex exec` and `make test` execute inside the target repo (and pick up its `AGENTS.md` conventions):

```bash
make intent-headers REPO='/path/to/target-repo' TARGETS='src'
make refactor-word-limit REPO='/path/to/target-repo' TARGETS='src' WORD_LIMIT=450
```

## Packaging / Alias

Local CLI wrapper (recommended):

```bash
cd /path/to/ts_code_improver
npm install
npm link
```

Then from anywhere:

```bash
cd /path/to/target-repo
tsci intent-headers TARGETS='src'
```

Simple shell alias (no install):

```bash
alias tsci='make -C /path/to/ts_code_improver'
```

Dry-run:

```bash
make refactor-word-limit-dry-run TARGETS='src' WORD_LIMIT=450
```
