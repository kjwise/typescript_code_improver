<!-- base: _base.md -->

ExecPlan:
1. Confirm the current word count ({{CURRENT_WORD_COUNT}}) and target max ({{WORD_LIMIT}}).
2. Identify cohesive chunks to extract (helpers, types, pure functions, adapters) into new production modules near this file.
3. Refactor by moving logic out; keep this file as a thin wrapper/orchestrator and preserve public exports/interfaces.
4. Re-check the deterministic word count (`[A-Za-z0-9_]+`). If still over the limit, repeat extraction (do not "compress" code via minifying/formatting tricks).
5. If tests fail (see feedback above), fix by adjusting production code only; never change tests.
6. Save changes.

Constraints:
- Keep behavior stable.
- Keep changes readable and consistent with the repo's style.
