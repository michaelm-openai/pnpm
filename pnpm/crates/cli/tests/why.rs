use assert_cmd::prelude::*;
use command_extra::CommandExtra;
use pacquet_testing_utils::bin::{AddMockedRegistry, CommandTempCwd};
use std::{ffi::OsStr, fs, path::Path, process::Command};
use tempfile::TempDir;

const DEP: &str = "@pnpm.e2e/dep-of-pkg-with-1-dep";
const HELLO: &str = "@pnpm.e2e/hello-world-js-bin";
const PKG: &str = "@pnpm.e2e/pkg-with-1-dep";

fn setup() -> (TempDir, std::path::PathBuf, AddMockedRegistry) {
    let CommandTempCwd { root, workspace, npmrc_info, .. } =
        CommandTempCwd::init().add_mocked_registry();
    (root, workspace, npmrc_info)
}

fn pacquet(workspace: &Path, args: impl IntoIterator<Item = impl AsRef<OsStr>>) -> Command {
    Command::cargo_bin("pnpm")
        .expect("find the pnpm binary")
        .with_current_dir(workspace)
        .with_args(args)
}

fn write_manifest(workspace: &Path, dependencies: &str) {
    let manifest =
        format!(r#"{{ "name": "test-why", "version": "1.0.0", "dependencies": {dependencies} }}"#);
    fs::write(workspace.join("package.json"), manifest).expect("write package.json");
}

#[test]
fn why_fails_without_package_name() {
    let (_root, workspace, _anchor) = setup();

    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why"]).output().expect("run pacquet why");
    assert!(!output.status.success(), "why without args should fail");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("requires the package name or --find-by=<finder-name>"),
        "should show error about missing package name: {stderr}",
    );
    assert!(stderr.contains("ERR_PNPM_MISSING_PACKAGE_NAME"), "stderr: {stderr}");
}

#[test]
fn recursive_why_uses_the_active_dedicated_lockfile() {
    let (_root, workspace, _anchor) = setup();
    fs::write(
        workspace.join("pnpm-workspace.yaml"),
        "packages:\n  - packages/*\nsharedWorkspaceLockfile: false\n",
    )
    .expect("write workspace manifest");
    write_manifest(&workspace, "{}");
    let app = workspace.join("packages/app");
    fs::create_dir_all(&app).expect("create app project");
    fs::write(
        app.join("package.json"),
        format!(
            r#"{{ "name": "app", "version": "1.0.0", "dependencies": {{ "{PKG}": "100.0.0" }} }}"#,
        ),
    )
    .expect("write app manifest");
    pacquet(&app, ["install"]).assert().success();

    let output = pacquet(&app, ["-r", "why", PKG]).output().expect("run recursive pacquet why");

    assert!(output.status.success(), "recursive why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains(PKG) && stdout.contains("app@1.0.0"),
        "recursive why should query the active project lockfile: {stdout}",
    );
}

#[test]
fn why_shows_reverse_tree_for_direct_dep() {
    let (_root, workspace, _anchor) = setup();

    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();
    let modules_manifest_path = workspace.join("node_modules/.modules.yaml");
    let mut modules_manifest: serde_json::Value = serde_json::from_slice(
        &fs::read(&modules_manifest_path).expect("read installed modules manifest"),
    )
    .expect("parse installed modules manifest");
    modules_manifest["virtualStoreDir"] = serde_json::Value::String(".pnpm".to_owned());
    fs::write(
        modules_manifest_path,
        serde_json::to_vec(&modules_manifest).expect("serialize installed modules manifest"),
    )
    .expect("write relative virtual store directory");
    fs::remove_file(workspace.join("pnpm-lock.yaml"))
        .expect("remove wanted lockfile to verify installed dependency metadata");

    let output = pacquet(&workspace, ["why", PKG]).output().expect("run pacquet why");
    assert!(output.status.success(), "why should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains(PKG), "should mention the package: {stdout}");
    assert!(stdout.contains("100.0.0"), "should show the version: {stdout}");
    assert!(stdout.contains("test-why"), "should show the project as a dependent: {stdout}");
}

#[test]
fn why_lockfile_only_reads_the_wanted_lockfile_without_node_modules() {
    let (_root, workspace, _anchor) = setup();

    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();
    fs::remove_dir_all(workspace.join("node_modules")).expect("remove installed modules");

    let output = pacquet(&workspace, ["why", PKG, "--lockfile-only"])
        .output()
        .expect("run lockfile-only pacquet why");

    assert!(output.status.success(), "lockfile-only why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains(PKG), "should read the target from pnpm-lock.yaml: {stdout}");
    assert!(stdout.contains("test-why"), "should retain the project dependent: {stdout}");
}

#[test]
fn why_lockfile_only_does_not_parse_malformed_installed_metadata() {
    let (_root, workspace, _anchor) = setup();

    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();
    fs::write(workspace.join("node_modules/.modules.yaml"), "invalid: [\n")
        .expect("write malformed installed modules metadata");
    fs::write(workspace.join("node_modules/.pnpm/lock.yaml"), "invalid: [\n")
        .expect("write malformed current lockfile");

    let output = pacquet(&workspace, ["why", PKG, "--lockfile-only", "--json"])
        .output()
        .expect("query the wanted lockfile without parsing installed metadata");

    assert!(
        output.status.success(),
        "installed metadata must not affect lockfile-only why: {}",
        String::from_utf8_lossy(&output.stderr),
    );
    let entries: Vec<serde_json::Value> =
        serde_json::from_slice(&output.stdout).expect("parse lockfile-only why output");
    assert!(entries.iter().any(|entry| entry["name"] == PKG));
}

#[test]
fn why_lockfile_only_uses_the_configured_virtual_store_directory() {
    let (_root, workspace, _anchor) = setup();
    let workspace_yaml = workspace.join("pnpm-workspace.yaml");
    let mut settings = fs::read_to_string(&workspace_yaml).expect("read workspace settings");
    settings.push_str("virtualStoreDir: custom-virtual-store\n");
    fs::write(workspace_yaml, settings).expect("configure a custom virtual store");
    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();

    let expected_package_dir = dunce::canonicalize(workspace.join("node_modules").join(PKG))
        .expect("resolve the installed package in the configured virtual store");
    let output = pacquet(&workspace, ["why", PKG, "--lockfile-only", "--json"])
        .output()
        .expect("run lockfile-only why with a configured virtual store");
    assert!(
        output.status.success(),
        "lockfile-only why should use the configured virtual store: {}",
        String::from_utf8_lossy(&output.stderr),
    );

    let entries: Vec<serde_json::Value> =
        serde_json::from_slice(&output.stdout).expect("parse lockfile-only why output");
    let actual_package_dir = entries
        .iter()
        .find(|entry| entry["name"] == PKG)
        .and_then(|entry| entry["path"].as_str())
        .map(Path::new)
        .expect("find the installed package path");
    assert_eq!(actual_package_dir, expected_package_dir);
}

#[test]
fn all_workspaces_why_reads_each_wanted_lockfile_without_node_modules() {
    let (_root, workspace, _anchor) = setup();
    fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        .expect("write root workspace manifest");
    fs::write(
        workspace.join("package.json"),
        r#"{ "name": "root", "version": "1.0.0", "private": true }"#,
    )
    .expect("write root package manifest");

    let target = workspace.join("packages/core");
    fs::create_dir_all(&target).expect("create target package");
    fs::write(target.join("package.json"), r#"{ "name": "@example/core", "version": "1.0.0" }"#)
        .expect("write target package manifest");
    pacquet(&workspace, ["install"]).assert().success();

    let nested = workspace.join("nested");
    let app = nested.join("apps/app");
    fs::create_dir_all(&app).expect("create nested workspace application");
    fs::write(nested.join("pnpm-workspace.yaml"), "packages:\n  - apps/*\n")
        .expect("write nested workspace manifest");
    fs::write(
        nested.join("package.json"),
        r#"{ "name": "nested-root", "version": "1.0.0", "private": true }"#,
    )
    .expect("write nested root package manifest");
    fs::write(
        app.join("package.json"),
        r#"{
            "name": "nested-app",
            "version": "1.0.0",
            "dependencies": {
                "@example/core": "file:../../../packages/core"
            }
        }"#,
    )
    .expect("write nested application package manifest");
    pacquet(&nested, ["install"]).assert().success();

    let invalid = workspace.join("invalid");
    fs::create_dir_all(&invalid).expect("create invalid sibling workspace");
    fs::write(invalid.join("pnpm-workspace.yaml"), "packages: [\n")
        .expect("write invalid sibling workspace manifest");

    for modules in [workspace.join("node_modules"), nested.join("node_modules")] {
        if modules.exists() {
            fs::remove_dir_all(modules).expect("remove installed modules");
        }
    }

    let output = pacquet(
        &workspace,
        ["--all-workspaces", "why", "@example/core", "--lockfile-only", "--json"],
    )
    .output()
    .expect("run cross-workspace lockfile-only why");

    assert!(output.status.success(), "cross-workspace why should succeed: {output:?}");
    let entries: Vec<serde_json::Value> =
        serde_json::from_slice(&output.stdout).expect("parse cross-workspace why JSON");
    let nested_workspace = dunce::canonicalize(&nested).expect("resolve nested workspace path");
    let nested_entry = entries
        .iter()
        .find(|entry| {
            entry["name"] == "@example/core"
                && entry["workspace"].as_str() == nested_workspace.to_str()
        })
        .unwrap_or_else(|| {
            panic!("find the target in the nested workspace lockfile: {entries:#?}")
        });
    assert!(
        nested_entry.to_string().contains("nested-app"),
        "the nested application should be reported as a dependent: {nested_entry}",
    );
    let nested_modules = nested_workspace.join("node_modules/.pnpm");
    assert!(
        nested_entry["path"]
            .as_str()
            .is_some_and(|path| Path::new(path).starts_with(&nested_modules)),
        "the nested target must use its own virtual store: {nested_entry}",
    );
}

#[test]
fn all_workspaces_why_preserves_overlapping_linked_workspace_importers() {
    let CommandTempCwd { pacquet, root, workspace, .. } = CommandTempCwd::init();
    fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        .expect("write root workspace manifest");
    fs::write(
        workspace.join("package.json"),
        r#"{ "name": "root", "version": "1.0.0", "private": true }"#,
    )
    .expect("write root package manifest");

    let core = workspace.join("packages/core");
    let shared = workspace.join("packages/shared");
    fs::create_dir_all(&core).expect("create shared target");
    fs::create_dir_all(&shared).expect("create multiply owned importer");
    fs::write(core.join("package.json"), r#"{ "name": "@example/core", "version": "1.0.0" }"#)
        .expect("write shared target manifest");
    fs::write(
        shared.join("package.json"),
        r#"{
          "name": "shared-app",
          "version": "1.0.0",
          "dependencies": { "@example/core": "workspace:*" }
        }"#,
    )
    .expect("write multiply owned importer manifest");
    fs::write(
        workspace.join("pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n  packages/core: {}\n  packages/shared:\n    dependencies:\n      '@example/core':\n        specifier: workspace:*\n        version: link:../core\n",
    )
    .expect("write root wanted lockfile");

    let nested = workspace.join("nested");
    fs::create_dir_all(&nested).expect("create nested workspace");
    fs::write(
        nested.join("pnpm-workspace.yaml"),
        "packages:\n  - .\n  - ../packages/core\n  - ../packages/shared\n",
    )
    .expect("write external nested package patterns");
    fs::write(
        nested.join("package.json"),
        r#"{ "name": "nested-root", "version": "1.0.0", "private": true }"#,
    )
    .expect("write nested root package manifest");
    fs::write(
        nested.join("pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n  ../packages/core: {}\n  ../packages/shared:\n    dependencies:\n      '@example/core':\n        specifier: workspace:*\n        version: link:../core\n",
    )
    .expect("write nested wanted lockfile");

    let output = pacquet
        .with_args([
            "--all-workspaces",
            "--filter",
            "...^@example/core",
            "why",
            "@example/core",
            "--lockfile-only",
            "--json",
        ])
        .output()
        .expect("run multiply owned workspace why");
    assert!(
        output.status.success(),
        "multiply owned workspace why should succeed: {}",
        String::from_utf8_lossy(&output.stderr),
    );

    let entries: Vec<serde_json::Value> =
        serde_json::from_slice(&output.stdout).expect("parse multiply owned why JSON");
    for owner in [&workspace, &nested] {
        let owner = dunce::canonicalize(owner).expect("canonicalize workspace owner");
        let entry = entries
            .iter()
            .find(|entry| {
                entry["name"] == "@example/core" && entry["workspace"].as_str() == owner.to_str()
            })
            .unwrap_or_else(|| {
                panic!("missing reverse tree for {}: {entries:#?}", owner.display())
            });
        assert!(
            entry.to_string().contains("shared-app"),
            "workspace link should retain its actual importer: {entry}",
        );
    }

    drop(root);
}

#[test]
fn all_workspaces_why_reads_nonshared_external_importer_lockfiles() {
    let CommandTempCwd { pacquet, root, workspace, .. } = CommandTempCwd::init();
    fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        .expect("write root workspace manifest");
    fs::write(
        workspace.join("package.json"),
        r#"{ "name": "root", "version": "1.0.0", "private": true }"#,
    )
    .expect("write root manifest");

    let core = workspace.join("packages/core");
    fs::create_dir_all(&core).expect("create root target");
    fs::write(core.join("package.json"), r#"{ "name": "@example/core", "version": "1.0.0" }"#)
        .expect("write target manifest");

    let nested = workspace.join("nested");
    let app = nested.join("apps/app");
    fs::create_dir_all(&app).expect("create independently locked nested application");
    fs::write(nested.join("pnpm-workspace.yaml"), "packages:\n  - apps/*\n")
        .expect("write nested workspace manifest");
    fs::write(nested.join(".npmrc"), "shared-workspace-lockfile=false\n")
        .expect("disable nested shared lockfile");
    fs::write(
        nested.join("package.json"),
        r#"{ "name": "nested-root", "version": "1.0.0", "private": true }"#,
    )
    .expect("write nested workspace root manifest");
    fs::write(
        app.join("package.json"),
        r#"{
          "name": "independently-locked-app",
          "version": "1.0.0",
          "dependencies": { "@example/core": "file:../../../packages/core" }
        }"#,
    )
    .expect("write independently locked importer manifest");
    fs::write(
        app.join("pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n\nimporters:\n  .:\n    dependencies:\n      '@example/core':\n        specifier: file:../../../packages/core\n        version: file:../../../packages/core\n\npackages:\n  '@example/core@file:../../../packages/core':\n    resolution: {directory: ../../../packages/core, type: directory}\n\nsnapshots:\n  '@example/core@file:../../../packages/core': {}\n",
    )
    .expect("write importer-specific wanted lockfile");

    let output = pacquet
        .with_args([
            "--all-workspaces",
            "--filter",
            "...^@example/core",
            "why",
            "@example/core",
            "--lockfile-only",
            "--json",
        ])
        .output()
        .expect("run independently locked cross-workspace why");
    assert!(
        output.status.success(),
        "independently locked cross-workspace why should succeed: {}",
        String::from_utf8_lossy(&output.stderr),
    );

    let entries: Vec<serde_json::Value> =
        serde_json::from_slice(&output.stdout).expect("parse independently locked why JSON");
    let owner = dunce::canonicalize(&nested).expect("canonicalize nested workspace owner");
    let entry = entries
        .iter()
        .find(|entry| {
            entry["name"] == "@example/core" && entry["workspace"].as_str() == owner.to_str()
        })
        .unwrap_or_else(|| panic!("find importer-specific lockfile reverse tree: {entries:#?}"));
    assert!(
        entry.to_string().contains("independently-locked-app"),
        "the external importer's own lockfile should be queried: {entry}",
    );

    drop(root);
}

#[test]
fn all_workspaces_why_reads_explicit_nested_lockfile_directory() {
    let CommandTempCwd { root, workspace, .. } = CommandTempCwd::init();
    fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        .expect("write root workspace manifest");
    fs::write(
        workspace.join("package.json"),
        r#"{ "name": "root", "version": "1.0.0", "private": true }"#,
    )
    .expect("write root manifest");

    let core = workspace.join("packages/core");
    fs::create_dir_all(&core).expect("create root target");
    fs::write(core.join("package.json"), r#"{ "name": "@example/core", "version": "1.0.0" }"#)
        .expect("write target manifest");

    let nested = workspace.join("nested");
    let app = nested.join("apps/app");
    let lockfile_dir = nested.join("custom-lockfiles");
    fs::create_dir_all(&app).expect("create nested application");
    fs::create_dir_all(&lockfile_dir).expect("create configured nested lockfile directory");
    fs::write(
        nested.join("pnpm-workspace.yaml"),
        "packages:\n  - apps/*\nsharedWorkspaceLockfile: false\nlockfileDir: custom-lockfiles\n",
    )
    .expect("write nested workspace settings");
    fs::write(
        nested.join("package.json"),
        r#"{ "name": "nested-root", "version": "1.0.0", "private": true }"#,
    )
    .expect("write nested workspace root manifest");
    fs::write(
        app.join("package.json"),
        r#"{
          "name": "custom-lockfile-app",
          "version": "1.0.0",
          "dependencies": { "@example/core": "file:../../../packages/core" }
        }"#,
    )
    .expect("write nested importer manifest");
    fs::write(
        lockfile_dir.join("pnpm-lock.yaml"),
        "lockfileVersion: '9.0'\n\nimporters:\n  ../apps/app:\n    dependencies:\n      '@example/core':\n        specifier: file:../../../packages/core\n        version: file:../../packages/core\n\npackages:\n  '@example/core@file:../../packages/core':\n    resolution: {directory: ../../packages/core, type: directory}\n\nsnapshots:\n  '@example/core@file:../../packages/core': {}\n",
    )
    .expect("write explicitly configured wanted lockfile");

    for directory in ["env-lockfiles", "cli-lockfiles"] {
        let destination = nested.join(directory);
        fs::create_dir_all(&destination).expect("create override lockfile directory");
        fs::copy(lockfile_dir.join("pnpm-lock.yaml"), destination.join("pnpm-lock.yaml"))
            .expect("copy wanted lockfile for configuration override");
    }

    let owner = dunce::canonicalize(&nested).expect("canonicalize nested workspace owner");
    for (source, env_override, cli_override) in [
        ("workspace configuration", None, None),
        ("environment configuration", Some("env-lockfiles"), None),
        ("command-line configuration", None, Some("--config.lockfile-dir=cli-lockfiles")),
    ] {
        let mut args = vec![
            "--all-workspaces",
            "--filter",
            "...^@example/core",
            "why",
            "@example/core",
            "--lockfile-only",
            "--json",
        ];
        if let Some(cli_override) = cli_override {
            args.insert(0, cli_override);
        }
        let mut command = pacquet(&workspace, args);
        if let Some(env_override) = env_override {
            command.env("PNPM_CONFIG_LOCKFILE_DIR", env_override);
        }
        let output =
            command.output().expect("run cross-workspace why with configured nested lockfile");
        assert!(
            output.status.success(),
            "cross-workspace why should read the {source} lockfile: {}",
            String::from_utf8_lossy(&output.stderr),
        );

        let entries: Vec<serde_json::Value> =
            serde_json::from_slice(&output.stdout).expect("parse configured-lockfile why JSON");
        let entry = entries
            .iter()
            .find(|entry| {
                entry["name"] == "@example/core" && entry["workspace"].as_str() == owner.to_str()
            })
            .unwrap_or_else(|| panic!("find {source} nested lockfile reverse tree: {entries:#?}"));
        assert!(
            entry.to_string().contains("custom-lockfile-app"),
            "the {source} lockfile should retain its nested importer: {entry}",
        );
    }

    drop(root);
}

#[test]
fn why_shows_reverse_tree_for_transitive_dep() {
    let (_root, workspace, _anchor) = setup();

    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", DEP]).output().expect("run pacquet why");
    assert!(output.status.success(), "why should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains(DEP), "should mention the package: {stdout}");
    assert!(stdout.contains(PKG), "should show PKG as a dependent: {stdout}");
    assert!(stdout.contains("test-why"), "should show the project as a dependent: {stdout}");
}

#[test]
fn why_with_glob_pattern() {
    let (_root, workspace, _anchor) = setup();

    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0", "{DEP}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", "@pnpm.e2e/*"]).output().expect("run pacquet why");
    assert!(output.status.success(), "why with glob should succeed");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains(PKG), "should mention pkg-with-1-dep: {stdout}");
    assert!(stdout.contains(DEP), "should mention dep-of-pkg-with-1-dep: {stdout}");
}

#[test]
fn why_without_lockfile_returns_empty() {
    let (_root, workspace, _anchor) = setup();

    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));

    let output = pacquet(&workspace, ["why", PKG]).output().expect("run pacquet why");
    assert!(output.status.success(), "why without lockfile should succeed like pnpm: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.is_empty(), "should produce no output without lockfile: {stdout}");
}

#[test]
fn why_depth_limits_output() {
    let (_root, workspace, _anchor) = setup();

    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();

    let output_full =
        pacquet(&workspace, ["why", DEP]).output().expect("run pacquet why --depth unset");
    let output_depth1 = pacquet(&workspace, ["why", DEP, "--depth", "1"])
        .output()
        .expect("run pacquet why --depth 1");

    let full_stdout = String::from_utf8_lossy(&output_full.stdout);
    let depth1_stdout = String::from_utf8_lossy(&output_depth1.stdout);
    assert!(full_stdout.contains("test-why"), "full output shows project: {full_stdout}");
    assert!(depth1_stdout.contains(DEP), "depth=1 output still shows the target: {depth1_stdout}");
    assert!(depth1_stdout.contains(PKG), "depth=1 output shows direct parent: {depth1_stdout}");
}

#[test]
fn why_from_workspace_member_stays_within_forward_workspace_link_closure() {
    let (_root, workspace, _anchor) = setup();
    fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        .expect("write workspace manifest");
    write_manifest(&workspace, "{}");

    let app = workspace.join("packages/app");
    let linked = workspace.join("packages/linked");
    let sibling = workspace.join("packages/sibling");
    for project in [&app, &linked, &sibling] {
        fs::create_dir_all(project).expect("create workspace project");
    }
    fs::write(
        app.join("package.json"),
        r#"{ "name": "app", "version": "1.0.0", "dependencies": { "linked": "workspace:*" } }"#,
    )
    .expect("write app package.json");
    fs::write(
        linked.join("package.json"),
        format!(
            r#"{{ "name": "linked", "version": "1.0.0", "dependencies": {{ "{PKG}": "100.0.0" }} }}"#,
        ),
    )
    .expect("write linked package.json");
    fs::write(
        sibling.join("package.json"),
        format!(
            r#"{{ "name": "sibling", "version": "1.0.0", "dependencies": {{ "{HELLO}": "1.0.0" }} }}"#,
        ),
    )
    .expect("write sibling package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let sibling_output = pacquet(&app, ["why", HELLO]).output().expect("query sibling dependency");
    assert!(sibling_output.status.success(), "why should succeed: {sibling_output:?}");
    let sibling_stdout = String::from_utf8_lossy(&sibling_output.stdout);
    assert!(
        sibling_stdout.is_empty(),
        "a dependency reachable only from a sibling must not be reported: {sibling_stdout}",
    );

    let linked_output = pacquet(&app, ["why", PKG]).output().expect("query linked dependency");
    assert!(linked_output.status.success(), "why should succeed: {linked_output:?}");
    let linked_stdout = String::from_utf8_lossy(&linked_output.stdout);
    assert!(linked_stdout.contains(PKG), "linked dependency should be reported: {linked_stdout}");
    assert!(
        linked_stdout.contains("linked@1.0.0"),
        "the forward workspace-link closure should be retained: {linked_stdout}",
    );
}

#[test]
fn filtered_why_excludes_unselected_workspace_siblings() {
    let (_root, workspace, _anchor) = setup();
    fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        .expect("write workspace manifest");
    write_manifest(&workspace, "{}");

    let app = workspace.join("packages/app");
    let sibling = workspace.join("packages/sibling");
    fs::create_dir_all(&app).expect("create app project");
    fs::create_dir_all(&sibling).expect("create sibling project");
    fs::write(
        app.join("package.json"),
        format!(
            r#"{{ "name": "app", "version": "1.0.0", "dependencies": {{ "{PKG}": "100.0.0" }} }}"#,
        ),
    )
    .expect("write app package.json");
    fs::write(
        sibling.join("package.json"),
        format!(
            r#"{{ "name": "sibling", "version": "1.0.0", "dependencies": {{ "{HELLO}": "1.0.0" }} }}"#,
        ),
    )
    .expect("write sibling package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let excluded = pacquet(&workspace, ["--filter", "app", "why", HELLO])
        .output()
        .expect("query unselected sibling dependency");
    assert!(excluded.status.success(), "filtered why should succeed: {excluded:?}");
    assert!(
        String::from_utf8_lossy(&excluded.stdout).is_empty(),
        "a dependency reachable only from an unselected sibling must not be reported: {}",
        String::from_utf8_lossy(&excluded.stdout),
    );

    let included = pacquet(&workspace, ["--filter", "app", "why", PKG])
        .output()
        .expect("query selected dependency");
    assert!(included.status.success(), "filtered why should succeed: {included:?}");
    assert!(
        String::from_utf8_lossy(&included.stdout).contains(PKG),
        "a selected dependency should be reported: {}",
        String::from_utf8_lossy(&included.stdout),
    );
}

#[test]
fn why_is_recursive_by_default_inside_a_workspace() {
    let (_root, workspace, _anchor) = setup();
    fs::write(workspace.join("pnpm-workspace.yaml"), "packages:\n  - packages/*\n")
        .expect("write workspace manifest");
    write_manifest(&workspace, "{}");
    let sibling = workspace.join("packages/sibling");
    fs::create_dir_all(&sibling).expect("create workspace project");
    fs::write(
        sibling.join("package.json"),
        format!(
            r#"{{ "name": "sibling", "version": "1.0.0", "dependencies": {{ "{HELLO}": "1.0.0" }} }}"#,
        ),
    )
    .expect("write sibling package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", HELLO])
        .output()
        .expect("query default-recursive workspace dependency");

    assert!(output.status.success(), "recursive why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains(HELLO), "recursive why should include sibling dependencies: {stdout}");
    assert!(
        stdout.contains("sibling@1.0.0"),
        "recursive why should include the sibling importer: {stdout}",
    );
}

// --- ports of the TypeScript why command tests --------------------------------
//
// Source: pnpm11/deps/inspection/commands/test/listing/why.ts.

/// Port of upstream's `"why" should show reverse dependency tree for a
/// non-direct dependency`.
#[test]
fn why_shows_reverse_dependency_tree_for_a_non_direct_dependency() {
    let (_root, workspace, _anchor) = setup();
    fs::write(
        workspace.join("package.json"),
        format!(
            r#"{{ "name": "project", "version": "0.0.0", "dependencies": {{ "{DEP}": "100.0.0", "{PKG}": "100.0.0" }} }}"#,
        ),
    )
    .expect("write package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", "--prod", DEP]).output().expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines[0], format!("{DEP}@100.0.0"), "root is the searched package: {stdout}");
    assert!(
        lines.iter().any(|line| line.contains("project@0.0.0")),
        "shows project as a direct dependent: {stdout}",
    );
    assert!(
        lines.iter().any(|line| line.contains(&format!("{PKG}@100.0.0"))),
        "shows the transitive path: {stdout}",
    );
}

/// Port of upstream's `"why" should find packages by alias name when
/// using npm: protocol`.
#[test]
fn why_finds_packages_by_alias_name_when_using_npm_protocol() {
    let (_root, workspace, _anchor) = setup();
    fs::write(
        workspace.join("package.json"),
        format!(
            r#"{{ "name": "project", "version": "0.0.0", "dependencies": {{ "foo": "npm:{PKG}@100.0.0" }} }}"#,
        ),
    )
    .expect("write package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", "--prod", "foo"]).output().expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines[0], format!("{PKG}@100.0.0"), "root shows the canonical name: {stdout}");
    assert!(
        lines.iter().any(|line| line.contains("project@0.0.0")),
        "shows the project as dependent: {stdout}",
    );
}

/// Port of upstream's `"why" should find packages by actual package
/// name when using npm: protocol`.
#[test]
fn why_finds_packages_by_actual_name_when_using_npm_protocol() {
    let (_root, workspace, _anchor) = setup();
    fs::write(
        workspace.join("package.json"),
        format!(
            r#"{{ "name": "project", "version": "0.0.0", "dependencies": {{ "foo": "npm:{PKG}@100.0.0" }} }}"#,
        ),
    )
    .expect("write package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", "--prod", PKG]).output().expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines[0], format!("{PKG}@100.0.0"), "root shows the canonical name: {stdout}");
    assert!(
        lines.iter().any(|line| line.contains("project@0.0.0")),
        "shows the project as dependent: {stdout}",
    );
}

/// Port of upstream's `"why" should display parseable output`.
#[test]
fn why_displays_parseable_output() {
    let (_root, workspace, _anchor) = setup();
    fs::write(
        workspace.join("package.json"),
        format!(
            r#"{{ "name": "project", "version": "0.0.0", "dependencies": {{ "{DEP}": "100.0.0", "{PKG}": "100.0.0" }} }}"#,
        ),
    )
    .expect("write package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", "--parseable", "--prod", DEP])
        .output()
        .expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert!(
        lines.contains(&format!("project@0.0.0 > {DEP}@100.0.0").as_str()),
        "direct path is importer-first: {stdout}",
    );
    assert!(
        lines.contains(&format!("project@0.0.0 > {PKG}@100.0.0 > {DEP}@100.0.0").as_str()),
        "transitive path is importer-first: {stdout}",
    );
}

/// Port of upstream's `"why" should display finder message in tree
/// output`.
#[test]
fn why_displays_finder_message_in_tree_output() {
    let (_root, workspace, _anchor) = setup();
    write_finder_pnpmfile(&workspace, "'Found: has 1 dep'");
    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();

    let output =
        pacquet(&workspace, ["why", "--find-by=test-finder"]).output().expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines[0], format!("{PKG}@100.0.0"), "stdout: {stdout}");
    assert_eq!(lines[1], "\u{2502} Found: has 1 dep", "stdout: {stdout}");
}

/// Port of upstream's `"why" should display finder message in JSON
/// output`.
#[test]
fn why_displays_finder_message_in_json_output() {
    let (_root, workspace, _anchor) = setup();
    write_finder_pnpmfile(&workspace, "'custom message'");
    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", "--json", "--find-by=test-finder"])
        .output()
        .expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).expect("parse why JSON");
    let matched = parsed
        .as_array()
        .expect("array output")
        .iter()
        .find(|result| result["name"] == PKG)
        .expect("the finder-matched package is present");
    assert_eq!(matched["searchMessage"], "custom message");
}

/// Port of upstream's `"why" finder can read manifest from store`.
#[test]
fn why_finder_can_read_manifest_from_store() {
    let (_root, workspace, _anchor) = setup();
    fs::write(
        workspace.join(".pnpmfile.cjs"),
        format!(
            r"
module.exports = {{ finders: {{ 'manifest-reader': (ctx) => {{
  const manifest = ctx.readManifest()
  if (manifest && manifest.name === '{PKG}') {{
    return 'description: ' + (manifest.description ?? 'none')
  }}
  return false
}} }} }}
",
        ),
    )
    .expect("write .pnpmfile.cjs");
    write_manifest(&workspace, &format!(r#"{{ "{PKG}": "100.0.0" }}"#));
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", "--json", "--find-by=manifest-reader"])
        .output()
        .expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let parsed: serde_json::Value = serde_json::from_slice(&output.stdout).expect("parse why JSON");
    let matched = parsed
        .as_array()
        .expect("array output")
        .iter()
        .find(|result| result["name"] == PKG)
        .expect("the finder-matched package is present");
    let message = matched["searchMessage"].as_str().expect("searchMessage string");
    assert!(message.starts_with("description: "), "searchMessage: {message}");
}

/// Port of upstream's `"why" should find file: protocol local packages`.
#[test]
fn why_finds_file_protocol_local_packages() {
    let (_root, workspace, _anchor) = setup();
    let local_pkg = workspace.join("local-pkg");
    fs::create_dir_all(&local_pkg).expect("create local-pkg");
    fs::write(local_pkg.join("package.json"), r#"{ "name": "my-local-pkg", "version": "1.0.0" }"#)
        .expect("write local-pkg package.json");
    fs::write(
        workspace.join("package.json"),
        r#"{ "name": "project", "version": "0.0.0", "dependencies": { "my-alias": "file:./local-pkg" } }"#,
    )
    .expect("write package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let output =
        pacquet(&workspace, ["why", "--prod", "my-local-pkg"]).output().expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let lines: Vec<&str> = stdout.lines().collect();
    assert!(lines[0].contains("my-local-pkg"), "finds the local package: {stdout}");
    assert!(
        lines.iter().any(|line| line.contains("project@0.0.0")),
        "shows the project as dependent: {stdout}",
    );
}

/// The importer leaf carries the dependency field it declares the chain
/// in, and the output ends with the `Found …` summary (mirrors the
/// `renderDependentsTree` contract exercised end to end).
#[test]
fn why_marks_importer_dep_field_and_prints_summary() {
    let (_root, workspace, _anchor) = setup();
    fs::write(
        workspace.join("package.json"),
        format!(
            r#"{{ "name": "project", "version": "0.0.0", "devDependencies": {{ "{PKG}": "100.0.0" }} }}"#,
        ),
    )
    .expect("write package.json");
    pacquet(&workspace, ["install"]).assert().success();

    let output = pacquet(&workspace, ["why", PKG]).output().expect("run pacquet why");
    assert!(output.status.success(), "why should succeed: {output:?}");
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert_eq!(
        stdout,
        format!(
            "{PKG}@100.0.0\n\u{2514}\u{2500}\u{2500} project@0.0.0 (devDependencies)\n\nFound 1 version of {PKG}\n"
        ),
    );
}

fn write_finder_pnpmfile(workspace: &Path, message_expr: &str) {
    fs::write(
        workspace.join(".pnpmfile.cjs"),
        format!(
            r"
module.exports = {{ finders: {{ 'test-finder': (ctx) => {{
  if (ctx.name === '{PKG}') {{
    return {message_expr}
  }}
  return false
}} }} }}
",
        ),
    )
    .expect("write .pnpmfile.cjs");
}
