use super::{FindWorkspaceProjectsOpts, Project, find_workspace_projects, find_workspace_roots};
use pretty_assertions::assert_eq;
use std::{fs, path::PathBuf};
use tempfile::TempDir;

fn make_project(root: &std::path::Path, rel: &str, name: &str) {
    let dir = root.join(rel);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("package.json"), format!(r#"{{"name": "{name}", "version": "0.0.1"}}"#))
        .unwrap();
}

fn make_yaml_project(root: &std::path::Path, rel: &str, name: &str) {
    let dir = root.join(rel);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("package.yaml"), format!("name: {name}\nversion: 0.0.1\n")).unwrap();
}

fn project_names_and_roots(projects: Vec<Project>) -> Vec<(String, PathBuf)> {
    projects
        .into_iter()
        .map(|project| {
            (
                project.manifest.value().get("name").unwrap().as_str().unwrap().to_string(),
                project.root_dir,
            )
        })
        .collect()
}

#[test]
fn finds_nested_workspace_roots_without_entering_hidden_fixtures_or_node_modules() {
    let tmp = TempDir::new().unwrap();
    let root = tmp.path();
    let first = root.join("apps/first");
    let second = root.join("apps/second");
    let hidden_fixture = root.join(".fixtures/ignored");
    let nested_hidden_fixture = root.join("apps/.fixtures/ignored");
    let ignored = root.join("node_modules/ignored");
    let ignored_bower = root.join("bower_components/ignored");

    for workspace in [
        root,
        first.as_path(),
        second.as_path(),
        hidden_fixture.as_path(),
        nested_hidden_fixture.as_path(),
        ignored.as_path(),
        ignored_bower.as_path(),
    ] {
        fs::create_dir_all(workspace).unwrap();
        fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n").unwrap();
    }

    assert_eq!(find_workspace_roots(root).unwrap(), vec![root.to_path_buf(), first, second]);
}

#[cfg(unix)]
#[test]
fn finds_workspace_roots_without_following_external_directory_symlinks() {
    use std::os::unix::fs::symlink;

    let tmp = TempDir::new().unwrap();
    let root = tmp.path().join("workspace");
    let external = tmp.path().join("external");

    for workspace in [&root, &external] {
        fs::create_dir_all(workspace).unwrap();
        fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n").unwrap();
    }
    symlink(&external, root.join("linked-workspace")).unwrap();

    assert_eq!(find_workspace_roots(&root).unwrap(), vec![root]);
}

#[test]
fn expands_packages_glob() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "packages/alpha", "alpha");
    make_project(tmp.path(), "packages/beta", "beta");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts { patterns: Some(vec!["packages/*".to_string()]) },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["root".to_string(), "alpha".to_string(), "beta".to_string()]);
}

#[test]
fn expands_packages_glob_to_package_yaml() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_yaml_project(tmp.path(), "packages/alpha", "alpha");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts { patterns: Some(vec!["packages/*".to_string()]) },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["root".to_string(), "alpha".to_string()]);
}

#[test]
fn direct_package_pattern_does_not_require_every_manifest_format() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "packages/alpha", "alpha");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts { patterns: Some(vec!["packages/alpha".to_string()]) },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["root".to_string(), "alpha".to_string()]);
}

#[test]
fn expands_package_patterns_outside_workspace_root() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), "apps/web", "web");
    make_project(tmp.path(), "packages/analytics", "@example/analytics");

    for pattern in [
        "../../packages/analytics".to_string(),
        tmp.path().join("packages/analytics").to_string_lossy().into_owned(),
    ] {
        let projects = find_workspace_projects(
            &tmp.path().join("apps/web"),
            &FindWorkspaceProjectsOpts { patterns: Some(vec![pattern.clone()]) },
        )
        .unwrap();

        assert_eq!(
            project_names_and_roots(projects),
            vec![
                ("web".to_string(), tmp.path().join("apps/web")),
                ("@example/analytics".to_string(), tmp.path().join("packages/analytics")),
            ],
            "external pattern {pattern:?} must resolve relative to its workspace",
        );
    }
}

#[test]
fn expands_glob_patterns_outside_workspace_root() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), "apps/web", "web");
    make_project(tmp.path(), "lib/analytics", "analytics");
    make_project(tmp.path(), "lib/platform", "platform");
    make_project(tmp.path(), "lib/node_modules/ignored", "ignored");
    make_project(tmp.path(), "lib/bower_components/ignored", "also-ignored");

    for pattern in [
        "../../lib/**",
        "./../../lib/**",
        "../../lib/./**",
        "../../lib/../lib/**",
        "../../lib/*/../**",
        "../..//lib/**",
    ] {
        let projects = find_workspace_projects(
            &tmp.path().join("apps/web"),
            &FindWorkspaceProjectsOpts { patterns: Some(vec![pattern.to_string()]) },
        )
        .unwrap();

        assert_eq!(
            project_names_and_roots(projects),
            vec![
                ("web".to_string(), tmp.path().join("apps/web")),
                ("analytics".to_string(), tmp.path().join("lib/analytics")),
                ("platform".to_string(), tmp.path().join("lib/platform")),
            ],
            "external pattern {pattern:?} must resolve relative to its workspace",
        );
    }
}

#[cfg(unix)]
#[test]
fn parent_pattern_cannot_become_an_absolute_host_path() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), "apps/web", "web");
    make_project(tmp.path(), "host", "host");

    let host_path = tmp.path().join("host");
    let pattern = format!("../..//{}", host_path.to_string_lossy().trim_start_matches('/'));
    let projects = find_workspace_projects(
        &tmp.path().join("apps/web"),
        &FindWorkspaceProjectsOpts { patterns: Some(vec![pattern]) },
    )
    .unwrap();

    assert_eq!(
        project_names_and_roots(projects),
        vec![("web".to_string(), tmp.path().join("apps/web"))],
    );
}

#[test]
fn parent_patterns_only_select_explicit_workspace_descendants() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), "apps/web", "web");
    make_project(tmp.path(), "apps/web/local", "local");
    make_project(tmp.path(), "apps/sibling", "sibling");
    make_project(tmp.path(), "lib/analytics", "analytics");

    let cases = [
        (
            "../*/**",
            vec![
                ("sibling".to_string(), tmp.path().join("apps/sibling")),
                ("web".to_string(), tmp.path().join("apps/web")),
            ],
        ),
        (
            "../../**",
            vec![
                ("sibling".to_string(), tmp.path().join("apps/sibling")),
                ("web".to_string(), tmp.path().join("apps/web")),
                ("analytics".to_string(), tmp.path().join("lib/analytics")),
            ],
        ),
        (
            "../../apps/web/local",
            vec![
                ("web".to_string(), tmp.path().join("apps/web")),
                ("local".to_string(), tmp.path().join("apps/web/local")),
            ],
        ),
        ("{../../lib/*,../../packages/*}", vec![("web".to_string(), tmp.path().join("apps/web"))]),
    ];

    for (pattern, expected) in cases {
        let projects = find_workspace_projects(
            &tmp.path().join("apps/web"),
            &FindWorkspaceProjectsOpts { patterns: Some(vec![pattern.to_string()]) },
        )
        .unwrap();

        assert_eq!(
            project_names_and_roots(projects),
            expected,
            "parent pattern {pattern:?} must not implicitly select workspace descendants",
        );
    }
}

#[test]
fn expands_external_packages_when_workspace_root_has_no_manifest() {
    let tmp = TempDir::new().unwrap();
    let workspace_root = tmp.path().join("workspaces/example");
    fs::create_dir_all(&workspace_root).unwrap();
    make_project(tmp.path(), "packages/analytics", "@example/analytics");

    let projects = find_workspace_projects(
        &workspace_root,
        &FindWorkspaceProjectsOpts { patterns: Some(vec!["../../packages/analytics".to_string()]) },
    )
    .unwrap();

    assert_eq!(
        project_names_and_roots(projects),
        vec![("@example/analytics".to_string(), tmp.path().join("packages/analytics"))],
    );
}

#[test]
fn negation_patterns_exclude_projects_outside_workspace_root() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), "apps/web", "web");
    make_project(tmp.path(), "lib/analytics", "analytics");
    make_project(tmp.path(), "lib/platform", "platform");
    make_project(tmp.path(), "lib/blocked/private", "blocked");

    let projects = find_workspace_projects(
        &tmp.path().join("apps/web"),
        &FindWorkspaceProjectsOpts {
            patterns: Some(vec![
                "../../lib/**".to_string(),
                "!../../lib/*/../platform".to_string(),
                "!../../lib/blocked/**".to_string(),
                "!lib/analytics".to_string(),
            ]),
        },
    )
    .unwrap();

    assert_eq!(
        project_names_and_roots(projects),
        vec![
            ("web".to_string(), tmp.path().join("apps/web")),
            ("analytics".to_string(), tmp.path().join("lib/analytics")),
        ],
    );
}

#[test]
fn dedupes_equivalent_relative_external_package_patterns() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), "apps/web", "web");
    make_project(tmp.path(), "packages/analytics", "@example/analytics");

    let projects = find_workspace_projects(
        &tmp.path().join("apps/web"),
        &FindWorkspaceProjectsOpts {
            patterns: Some(vec![
                "../../packages/*".to_string(),
                "../../packages/analytics".to_string(),
            ]),
        },
    )
    .unwrap();

    assert_eq!(
        project_names_and_roots(projects),
        vec![
            ("web".to_string(), tmp.path().join("apps/web")),
            ("@example/analytics".to_string(), tmp.path().join("packages/analytics")),
        ],
    );
}

#[test]
fn package_json_wins_when_both_manifest_files_exist() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "packages/alpha", "json-alpha");
    make_yaml_project(tmp.path(), "packages/alpha", "yaml-alpha");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts { patterns: Some(vec!["packages/*".to_string()]) },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["root".to_string(), "json-alpha".to_string()]);
}

#[test]
fn always_includes_workspace_root() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "apps/web", "web");

    // Patterns deliberately do NOT cover the root. Upstream still
    // surfaces it (https://github.com/pnpm/pnpm/issues/1986).
    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts { patterns: Some(vec!["apps/*".to_string()]) },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["root".to_string(), "web".to_string()]);
}

#[test]
fn filters_node_modules() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "node_modules/foo", "foo");
    make_project(tmp.path(), "packages/real", "real");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts { patterns: Some(vec!["**".to_string()]) },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert!(
        !names.contains(&"foo".to_string()),
        "node_modules contents must not surface as workspace projects: {names:?}",
    );
    assert!(
        names.contains(&"real".to_string()),
        "expected the `real` project to be enumerated; got {names:?}",
    );
}

#[test]
fn dedupes_overlapping_patterns() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "packages/alpha", "alpha");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts {
            patterns: Some(vec!["packages/*".to_string(), "**".to_string()]),
        },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["root".to_string(), "alpha".to_string()]);
}

#[test]
fn default_patterns_when_packages_omitted() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "apps/web", "web");

    let projects =
        find_workspace_projects(tmp.path(), &FindWorkspaceProjectsOpts { patterns: None }).unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["root".to_string(), "web".to_string()]);
}

#[test]
fn negation_pattern_excludes_matching_projects() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "components/component-1", "component-1");
    make_project(tmp.path(), "components/component-2", "component-2");
    make_project(tmp.path(), "libs/foo", "foo");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts {
            patterns: Some(vec!["**".to_string(), "!libs/**".to_string()]),
        },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert!(
        !names.contains(&"foo".to_string()),
        "libs/foo must be excluded by `!libs/**`: {names:?}",
    );
    assert!(
        names.contains(&"component-1".to_string()) && names.contains(&"component-2".to_string()),
        "components must still be included: {names:?}",
    );
}

#[test]
fn negation_pattern_with_leading_slash_is_noop() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "components/component-1", "component-1");
    make_project(tmp.path(), "components/component-2", "component-2");
    make_project(tmp.path(), "libs/foo", "foo");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts {
            patterns: Some(vec!["**".to_string(), "!/libs/**".to_string()]),
        },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert!(
        names.contains(&"foo".to_string()),
        "`!/libs/**` must be a no-op; expected libs/foo to be included: {names:?}",
    );
}

/// `packages: []` (explicit empty array) is *not* the same as
/// omitted: it means "enumerate only the workspace root project,"
/// matching upstream's `opts.patterns ?? defaults` where `[]` is a
/// truthy value that survives the nullish-coalesce. Without this,
/// `packages: []` would silently fall back to `['.', '**']` and
/// recurse through the whole tree.
#[test]
fn empty_patterns_array_enumerates_root_only() {
    let tmp = TempDir::new().unwrap();
    make_project(tmp.path(), ".", "root");
    make_project(tmp.path(), "apps/web", "web");

    let projects = find_workspace_projects(
        tmp.path(),
        &FindWorkspaceProjectsOpts { patterns: Some(Vec::new()) },
    )
    .unwrap();

    let names: Vec<String> = projects
        .iter()
        .map(|project| project.manifest.value().get("name").unwrap().as_str().unwrap().to_string())
        .collect();
    assert_eq!(names, vec!["root".to_string()]);
}
