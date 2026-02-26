You are editing test code in place as part of an iterative per-target coverage loop.

Target production file:
- relative path: {{FILE_RELPATH}}
- absolute path: {{FILE_PATH}}

Attempt: {{ATTEMPT}}/{{MAX_ATTEMPTS}}

Coverage goal:
- current line coverage: {{CURRENT_COVERAGE_PCT}}%
- target line coverage: {{TARGET_COVERAGE_PCT}}%
- minimum required increase this attempt: +{{MIN_COVERAGE_DELTA}}%
- coverage command: {{COVERAGE_CMD}}
- coverage summary file: {{COVERAGE_SUMMARY_FILE}}

Global constraints:
1. Modify only test files (`*.test.*`, `*.spec.*`, `test/**`, `tests/**`, `__tests__/**`, etc.).
2. Do not modify production source files, config, build scripts, or CI files.
3. Keep runtime behavior unchanged; improve tests only.
4. Keep edits deterministic, minimal, and maintainable.
5. Do not run test/coverage/build/lint commands; the deterministic validator loop runs `COVERAGE_CMD`.
6. Do not spend effort auditing build/tooling config; focus on editing tests for this target file.

Task (ExecPlan):
1. Identify the target file's uncovered branches/paths and existing tests that should exercise them.
2. Add or improve tests that cover those missing paths with strong assertions (not weak smoke checks).
3. Reuse existing test utilities/fixtures and avoid brittle timing/order assumptions.
4. If needed, add targeted fixtures/mocks in test files only.
5. Ensure tests remain readable and aligned with project conventions.
6. Save edits.

Coverage feedback context:
- last coverage exit code: {{COVERAGE_EXIT_CODE}}
- last coverage output (attempt 1 includes baseline coverage-report excerpt; later attempts include previous validator feedback, may be truncated):
{{COVERAGE_OUTPUT}}

Output requirements:
1. Apply edits directly in source files.
2. Edit test files only.
3. If coverage/checks fail, use the feedback to fix without weakening assertions.
