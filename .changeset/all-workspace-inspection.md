---
"@pnpm/config.reader": minor
"@pnpm/deps.inspection.commands": minor
"@pnpm/deps.inspection.list": minor
"@pnpm/deps.inspection.tree-builder": minor
"@pnpm/workspace.projects-filter": minor
"@pnpm/workspace.projects-reader": minor
"pacquet": minor
"pnpm": minor
---

Add `--all-workspaces` to `pnpm list` and `pnpm why` for dependency queries spanning nested workspaces. Resolve project filters, production and development dependencies, local directory links, package finders, and lockfiles in the workspace that owns each project. Preserve JSON and parseable output, skip incompatible nested workspaces with a warning, and reject this flag for commands that modify dependencies.
