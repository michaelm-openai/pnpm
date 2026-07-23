---
"@pnpm/workspace.projects-reader": patch
"pacquet": patch
"pnpm": patch
---

Fix parent-relative workspace package patterns such as `../../packages/*`. Resolve packages and exclusions against the declaring workspace, prevent malformed patterns from becoming absolute paths, and ignore dependency directories in both workspace implementations.
