<!-- base: _base.md -->

ExecPlan:
1. Inspect the top of the file for required first-line directives (shebang, `"use client"`, `"use server"`, etc) and any existing file header comment(s).
2. If a documentation header already exists, improve it in place (do not add a second header). If there are multiple header-like blocks, consolidate into a single header and remove redundant ones.
3. Read the file to understand what it actually does: public exports/entrypoints, core responsibilities, key dependencies (imports), key inputs/outputs, and side effects (fs/network/env/logging/metrics).
4. Add or update a concise top-of-file header (4-8 lines) using the file's existing comment syntax, with these labels:
   - Intent: why this file exists.
   - Purpose: what it does at a high level.
   - Mappings: key inputs -> outputs, plus 1-3 key dependencies by name.
   - Side effects: notable IO, or `none` if truly none.
5. Quality bar: keep it concrete (mention real identifiers or module names), avoid boilerplate, and keep the diff header-only (no behavior changes).
6. Save changes.

Notes:
- Preserve required directives in their required positions; place the header immediately after them.
- If the file is a script (no exports), treat the file as the entrypoint and map inputs (env/args/files) -> outputs (stdout/files/network).
