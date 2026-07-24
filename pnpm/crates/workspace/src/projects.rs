//! Glob-expand `packages:` from `pnpm-workspace.yaml` into the
//! workspace's [`Project`] list.
//!
//! Out of scope (tracked as parity follow-ups):
//!
//! - `engines` / `os` / `cpu` installability filtering. Issue [#431]
//!   explicitly defers this.
//! - The `resolutions`-on-non-root warning. Single-line emission that
//!   can land when the reporter side is in place.
//! - Real-path resolution of `rootDir` for case-insensitive
//!   filesystems. Same divergence as [`root_finder`].
//!
//! [`root_finder`]: super::root_finder
//!
//! [#431]: https://github.com/pnpm/pacquet/issues/431

use crate::project_manifest::{ReadProjectManifestError, read_exact_project_manifest};
use derive_more::{Display, Error};
use miette::Diagnostic;
use pacquet_package_manifest::{PackageManifest, PackageManifestError};
use std::{
    collections::BTreeSet,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use wax::{
    Glob,
    walk::{Entry, FileIterator},
};

/// A project discovered under the workspace root.
///
/// Pacquet keeps this shape narrower than pnpm's project type (which
/// also carries `rootDirRealPath`, `modulesDir`, etc.). The fields here
/// are what `pacquet-package-manager` actually needs at install time;
/// anything else is read on demand from the manifest. If a caller
/// needs more, extend here rather than reaching back into the
/// `package.json` value directly.
pub struct Project {
    pub root_dir: PathBuf,
    pub manifest: PackageManifest,
}

/// Options for [`find_workspace_projects`].
#[derive(Debug, Default, Clone)]
pub struct FindWorkspaceProjectsOpts {
    /// Package discovery patterns. When `None`, the lower-level
    /// enumeration falls back to `['.', '**']`. Callers enumerating a
    /// real workspace manifest should pass
    /// [`crate::workspace_package_patterns`] instead.
    pub patterns: Option<Vec<String>>,
}

/// Error type of the public entry points.
#[derive(Debug, Display, Error, Diagnostic)]
#[non_exhaustive]
pub enum FindWorkspaceProjectsError {
    #[display("Invalid glob pattern in pnpm-workspace.yaml packages: {pattern:?}: {message}")]
    #[diagnostic(code(ERR_PNPM_WORKSPACE_INVALID_GLOB))]
    InvalidGlob {
        pattern: String,
        // Built once at construction. wax errors carry a borrow of the
        // input glob, so flatten to a string here for ergonomic storage.
        message: String,
    },

    #[display("Failed to walk workspace projects under {}: {source}", root.display())]
    #[diagnostic(code(ERR_PNPM_WORKSPACE_WALK_ERROR))]
    Walk {
        root: PathBuf,
        #[error(source)]
        source: std::io::Error,
    },

    #[diagnostic(transparent)]
    ReadManifest(#[error(source)] ReadProjectManifestError),
}

/// Find every project under `workspace_root` matching `opts.patterns`.
///
/// The per-project installability and non-root-manifest validations are
/// explicitly deferred by [#431]. When validation lands, this entry
/// point grows the filter; today it's a thin wrapper over
/// [`find_workspace_projects_no_check`].
///
/// [#431]: https://github.com/pnpm/pacquet/issues/431
pub fn find_workspace_projects(
    workspace_root: &Path,
    opts: &FindWorkspaceProjectsOpts,
) -> Result<Vec<Project>, FindWorkspaceProjectsError> {
    find_workspace_projects_no_check(workspace_root, opts)
}

/// Find the current workspace and every nested workspace, excluding installed dependencies.
pub fn find_workspace_roots(
    workspace_root: &Path,
) -> Result<Vec<PathBuf>, FindWorkspaceProjectsError> {
    let pattern = "**/pnpm-workspace.yaml";
    let glob = Glob::new(pattern).map_err(|err| FindWorkspaceProjectsError::InvalidGlob {
        pattern: pattern.to_string(),
        message: err.to_string(),
    })?;
    let ignored =
        wax::any(["**/.*/**", "**/.git/**", "**/bower_components/**", "**/node_modules/**"])
            .map_err(|err| FindWorkspaceProjectsError::InvalidGlob {
                pattern: "<built-in workspace ignore>".to_string(),
                message: err.to_string(),
            })?;
    let walk = glob.walk(workspace_root).not(ignored).map_err(|err| {
        FindWorkspaceProjectsError::InvalidGlob {
            pattern: pattern.to_string(),
            message: err.to_string(),
        }
    })?;
    let mut roots = BTreeSet::from([workspace_root.to_path_buf()]);

    for entry in walk {
        let entry = entry.map_err(|err| FindWorkspaceProjectsError::Walk {
            root: workspace_root.to_path_buf(),
            source: std::io::Error::other(err.to_string()),
        })?;
        if let Some(root) = entry.path().parent() {
            roots.insert(root.to_path_buf());
        }
    }

    Ok(roots.into_iter().collect())
}

/// Skip-validation variant.
pub fn find_workspace_projects_no_check(
    workspace_root: &Path,
    opts: &FindWorkspaceProjectsOpts,
) -> Result<Vec<Project>, FindWorkspaceProjectsError> {
    // When no patterns were configured, search the workspace root
    // non-recursively *and* recursively. The two-pattern fallback fires
    // only on `None`, not on `Some(vec![])` — an explicit empty array
    // means "enumerate only the workspace root" (which is
    // unconditionally added below per
    // <https://github.com/pnpm/pnpm/issues/1986>).
    let default_patterns = [".".to_string(), "**".to_string()];
    let patterns: &[String] = match opts.patterns.as_deref() {
        Some(p) => p,
        None => &default_patterns,
    };

    // `!`-prefixed patterns are negations. wax does not accept `!`
    // inside `Glob::new()`, so split them out and feed them through
    // `.not()` instead. `!/...` remains a no-op: relative workspace
    // paths never match that absolute form.
    let mut include_patterns: Vec<&str> = Vec::new();
    let mut user_negation_globs: Vec<String> = Vec::new();
    for pattern in patterns {
        if let Some(body) = pattern.strip_prefix('!') {
            let Some(body) = normalize_relative_pattern(body) else {
                continue;
            };
            if body.ends_with("/**") {
                user_negation_globs.push(body.clone());
            }
            for normalized in normalize_manifest_patterns(&body) {
                Glob::new(&normalized).map_err(|err| FindWorkspaceProjectsError::InvalidGlob {
                    pattern: pattern.clone(),
                    message: err.to_string(),
                })?;
                user_negation_globs.push(normalized);
            }
        } else {
            include_patterns.push(pattern);
        }
    }

    // wax's `not` takes a single pattern; combine the ignores with
    // `wax::any` so the walk filters them all in one pass (ignoring
    // `**/node_modules/**` and `**/bower_components/**`).
    // Built once outside the per-pattern loop and `.clone()`-d into each
    // `Walk::not` call (both `Glob` and `Any` derive `Clone` in wax),
    // since `IGNORE_PATTERNS` is a constant and reparsing it on every
    // user-supplied pattern is wasted work.
    let ignore_template = wax::any(
        IGNORE_PATTERNS
            .iter()
            .copied()
            .chain(user_negation_globs.iter().map(std::string::String::as_str)),
    )
    .map_err(|err| FindWorkspaceProjectsError::InvalidGlob {
        pattern: "<built-in ignore>".to_string(),
        message: err.to_string(),
    })?;

    let mut manifest_paths: BTreeSet<PathBuf> = BTreeSet::new();
    for pattern in include_patterns {
        for normalized in normalize_manifest_patterns(pattern) {
            let (walk_root, walk_pattern) = rebase_parent_pattern(workspace_root, &normalized);
            if is_literal_pattern(walk_pattern) && !walk_root.join(walk_pattern).is_file() {
                continue;
            }
            let glob =
                Glob::new(walk_pattern).map_err(|err| FindWorkspaceProjectsError::InvalidGlob {
                    pattern: pattern.to_string(),
                    message: err.to_string(),
                })?;
            let skip_workspace_descendants = walk_root != workspace_root
                && workspace_root.strip_prefix(walk_root).is_ok_and(|relative_workspace| {
                    let literal_prefix: PathBuf = walk_pattern
                        .split('/')
                        .take_while(|component| is_literal_pattern(component))
                        .collect();
                    !literal_prefix.starts_with(relative_workspace)
                });

            let rebased_negations: Vec<String> = if walk_root == workspace_root {
                Vec::new()
            } else {
                user_negation_globs
                    .iter()
                    .filter_map(|negation| {
                        rebase_ignore_pattern(workspace_root, walk_root, negation)
                    })
                    .collect()
            };
            let walk_ignore = if walk_root == workspace_root {
                ignore_template.clone()
            } else {
                wax::any(
                    IGNORE_PATTERNS
                        .iter()
                        .copied()
                        .chain(rebased_negations.iter().map(String::as_str)),
                )
                .map_err(|err| FindWorkspaceProjectsError::InvalidGlob {
                    pattern: "<workspace ignore>".to_string(),
                    message: err.to_string(),
                })?
            };
            let walk = glob.walk(walk_root).not(walk_ignore).map_err(|err| {
                FindWorkspaceProjectsError::InvalidGlob {
                    pattern: pattern.to_string(),
                    message: err.to_string(),
                }
            })?;

            for entry in walk {
                let entry = entry.map_err(|err| FindWorkspaceProjectsError::Walk {
                    root: workspace_root.to_path_buf(),
                    source: std::io::Error::other(err.to_string()),
                })?;

                if skip_workspace_descendants && entry.path().starts_with(workspace_root) {
                    continue;
                }

                manifest_paths.insert(entry.path().to_path_buf());
            }
        }
    }

    for basename in PROJECT_MANIFEST_BASENAMES {
        let root_manifest = workspace_root.join(basename);
        if root_manifest.is_file() {
            manifest_paths.insert(root_manifest);
        }
    }

    // Sort lexicographically by `rootDir` (= parent of the manifest).
    let mut sorted: Vec<PathBuf> = manifest_paths.into_iter().collect();
    sorted.sort_by(|left, right| {
        let dir_left = left.parent().unwrap_or_else(|| Path::new(""));
        let dir_right = right.parent().unwrap_or_else(|| Path::new(""));
        dir_left.cmp(dir_right)
    });

    let mut projects = Vec::with_capacity(sorted.len());
    let mut seen_roots = BTreeSet::new();
    for manifest_path in sorted {
        let root_dir = manifest_path.parent().unwrap_or(workspace_root).to_path_buf();
        if seen_roots.contains(&root_dir) {
            continue;
        }
        let manifest = match read_exact_project_manifest(&manifest_path) {
            Ok(m) => m,
            // Swallow ENOENT mid-walk (a file vanished between listing
            // and reading). This is the exact-and-only carve-out: parse
            // errors, permission failures, and "is a directory" must
            // still propagate so a malformed `package.json` surfaces as
            // a diagnostic instead of being silently dropped from the
            // workspace.
            Err(ReadProjectManifestError::Read(PackageManifestError::Io(err)))
                if err.kind() == ErrorKind::NotFound =>
            {
                continue;
            }
            Err(ReadProjectManifestError::ReadFile { source, .. })
                if source.kind() == ErrorKind::NotFound =>
            {
                continue;
            }
            Err(ReadProjectManifestError::Read(PackageManifestError::NoImporterManifestFound(
                _,
            ))) => continue,
            Err(err) => return Err(FindWorkspaceProjectsError::ReadManifest(err)),
        };
        seen_roots.insert(root_dir.clone());
        projects.push(Project { root_dir, manifest });
    }

    Ok(projects)
}

/// Hardcoded ignore patterns. Enumerating a real workspace excludes
/// only `node_modules` and `bower_components`, not the `**/test/**` /
/// `**/tests/**` directories that the lower-level package-finding path
/// excludes.
const IGNORE_PATTERNS: &[&str] = &["**/node_modules/**", "**/bower_components/**"];
const PROJECT_MANIFEST_BASENAMES: &[&str] = &["package.json", "package.yaml"];

fn normalize_manifest_patterns(pattern: &str) -> Vec<String> {
    // Each user pattern is suffixed with every supported manifest basename
    // so the glob matches manifest files rather than directories.
    let normalized = if Path::new(pattern).is_absolute() {
        pattern.trim_end_matches('/').to_string()
    } else {
        let Some(normalized) = normalize_relative_pattern(pattern) else {
            return Vec::new();
        };
        normalized
    };
    if normalized.is_empty() {
        return Vec::new();
    }
    PROJECT_MANIFEST_BASENAMES.iter().map(|basename| format!("{normalized}/{basename}")).collect()
}

fn normalize_relative_pattern(pattern: &str) -> Option<String> {
    if Path::new(pattern).is_absolute() {
        return None;
    }

    let mut components: Vec<&str> = Vec::new();
    let mut brace_depth = 0_usize;
    for component in pattern.split('/') {
        match component {
            "" | "." => {}
            ".." if brace_depth == 0
                && components.last().is_some_and(|previous| *previous != "..") =>
            {
                components.pop();
            }
            _ => components.push(component),
        }

        for character in component.chars() {
            match character {
                '{' => brace_depth = brace_depth.saturating_add(1),
                '}' => brace_depth = brace_depth.saturating_sub(1),
                _ => {}
            }
        }
    }

    Some(components.join("/"))
}

fn rebase_parent_pattern<'root, 'pattern>(
    workspace_root: &'root Path,
    pattern: &'pattern str,
) -> (&'root Path, &'pattern str) {
    let mut walk_root = workspace_root;
    let mut walk_pattern = pattern;

    while let Some(remainder) = walk_pattern.strip_prefix("../") {
        walk_root = walk_root.parent().unwrap_or(walk_root);
        walk_pattern = remainder;
    }

    (walk_root, walk_pattern)
}

fn rebase_ignore_pattern(workspace_root: &Path, walk_root: &Path, pattern: &str) -> Option<String> {
    let (ignore_root, ignore_pattern) = rebase_parent_pattern(workspace_root, pattern);
    let root_prefix = pathdiff::diff_paths(ignore_root, walk_root)?;
    let mut combined = root_prefix
        .components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/");
    if !combined.is_empty() {
        combined.push('/');
    }
    combined.push_str(ignore_pattern);
    let normalized = normalize_relative_pattern(&combined)?;

    (!normalized.is_empty()
        && normalized != ".."
        && !normalized.starts_with("../")
        && !Path::new(&normalized).is_absolute())
    .then_some(normalized)
}

fn is_literal_pattern(pattern: &str) -> bool {
    !pattern.chars().any(|ch| matches!(ch, '*' | '?' | '[' | ']' | '{' | '}'))
}

#[cfg(test)]
mod tests;
