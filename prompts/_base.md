You are editing production code in place as part of an iterative per-file loop.

Target file:
- relative path: {{FILE_RELPATH}}
- absolute path: {{FILE_PATH}}

Attempt: {{ATTEMPT}}/{{MAX_ATTEMPTS}}

Global constraints:
1. Preserve runtime behavior and public interfaces unless the task explicitly says otherwise.
2. Do not touch tests, test fixtures, or snapshots.
3. Preserve any required first-line directives (shebang, `"use client"`, `"use server"`, etc) in their required positions.
4. Keep changes minimal, maintainable, and consistent with the repo's style.

Task (ExecPlan):
{{TASK_BODY}}

Feedback from previous attempt (if any):
- test command: {{TEST_CMD}}
- last exit code: {{TEST_EXIT_CODE}}
- last output (may be truncated):
{{TEST_OUTPUT}}

Output requirements:
1. Apply edits directly in source files.
2. If tests fail, use the output above to fix the issue without weakening tests.
