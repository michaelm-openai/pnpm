---
"@pnpm/deps.inspection.commands": minor
"@pnpm/deps.inspection.list": patch
"@pnpm/deps.inspection.tree-builder": patch
"pacquet": minor
"pnpm": minor
---

Add `pnpm why --lockfile-only` to inspect reverse dependencies directly from `pnpm-lock.yaml`. The TypeScript and Rust commands both work without installed dependencies and ignore missing or malformed installed-module metadata and current lockfiles.
