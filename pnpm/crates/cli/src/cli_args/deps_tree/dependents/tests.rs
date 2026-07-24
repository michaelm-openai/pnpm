use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use pacquet_lockfile::Lockfile;
use pacquet_modules_yaml::IncludedDependencies;
use pretty_assertions::assert_eq;

use super::{
    BuildDependentsOptions, DepField, DependentsTree, ImporterInfo,
    build_all_workspace_dependents_tree, build_dependents_tree,
};
use crate::cli_args::deps_tree::{
    TreeNodeId,
    graph::{
        BuildGraphOptions, DependencyGraph, build_all_workspace_dependency_graph,
        build_dependency_graph,
    },
    pkg_info::PkgInfoEnv,
    search::Searcher,
};

const EXTERNAL_LINK_LOCKFILE: &str = r"lockfileVersion: '9.0'
importers:
  apps/client:
    dependencies:
      legacy-analytics:
        specifier: workspace:*
        version: link:../../../shared/analytics
  ../shared/analytics: {}
";

fn load_lockfile(dir: &Path, yaml: &str) -> Lockfile {
    std::fs::write(dir.join("pnpm-lock.yaml"), yaml).unwrap();
    Lockfile::load_wanted_from_dir(dir).unwrap().unwrap()
}

fn mock_env<'a>(dir: &Path, lockfile: &'a Lockfile) -> PkgInfoEnv<'a> {
    PkgInfoEnv {
        lockfile_dir: dir.to_path_buf(),
        modules_dir: dir.join("node_modules"),
        virtual_store_dir: dir.join("node_modules/.pnpm"),
        virtual_store_dir_max_length: 120,
        registries: HashMap::new(),
        skipped: HashSet::new(),
        store_dir: None,
        current_lockfile: lockfile,
        wanted_lockfile: Some(lockfile),
        dep_types: HashMap::new(),
    }
}

fn include_all() -> IncludedDependencies {
    IncludedDependencies { dependencies: true, dev_dependencies: true, optional_dependencies: true }
}

fn importer_info(entries: &[(&str, &str, &str)]) -> HashMap<String, ImporterInfo> {
    entries
        .iter()
        .map(|(id, name, version)| {
            (
                (*id).to_string(),
                ImporterInfo { name: (*name).to_string(), version: (*version).to_string() },
            )
        })
        .collect()
}

fn build_all(
    env: &PkgInfoEnv<'_>,
    graph: &DependencyGraph,
    info: &HashMap<String, ImporterInfo>,
    query: &str,
) -> Vec<DependentsTree> {
    let search = Searcher::from_queries(&[query.to_string()]).unwrap();
    build_all_workspace_dependents_tree(&BuildDependentsOptions {
        env,
        graph,
        search: &search,
        importer_info: info,
    })
}

#[test]
fn all_workspace_graph_resolves_declared_external_importer() {
    let dir = tempfile::tempdir().unwrap();
    let lockfile = load_lockfile(dir.path(), EXTERNAL_LINK_LOCKFILE);
    let roots = [TreeNodeId::Importer("apps/client".to_string())];
    let opts =
        BuildGraphOptions { lockfile: &lockfile, include: include_all(), only_projects: false };

    let graph = build_all_workspace_dependency_graph(&roots, &opts, None);

    assert!(graph.nodes.contains_key(&TreeNodeId::Importer("../shared/analytics".to_string())));
}

#[test]
fn all_workspace_graph_excludes_unauthorized_external_importer() {
    let dir = tempfile::tempdir().unwrap();
    let lockfile = load_lockfile(dir.path(), EXTERNAL_LINK_LOCKFILE);
    let roots = [TreeNodeId::Importer("apps/client".to_string())];
    let opts =
        BuildGraphOptions { lockfile: &lockfile, include: include_all(), only_projects: false };
    let authorized_importer_ids = HashSet::from(["apps/client"]);

    let graph = build_all_workspace_dependency_graph(&roots, &opts, Some(&authorized_importer_ids));

    assert!(!graph.nodes.contains_key(&TreeNodeId::Importer("../shared/analytics".to_string())));
    let root = graph.nodes.get(&roots[0]).unwrap();
    assert!(root.edges.iter().all(|edge| edge.target.is_none()));
}

#[test]
fn ordinary_graph_does_not_follow_external_importer() {
    let dir = tempfile::tempdir().unwrap();
    let lockfile = load_lockfile(dir.path(), EXTERNAL_LINK_LOCKFILE);
    let roots = [TreeNodeId::Importer("apps/client".to_string())];
    let opts =
        BuildGraphOptions { lockfile: &lockfile, include: include_all(), only_projects: false };

    let graph = build_dependency_graph(&roots, &opts);

    assert!(!graph.nodes.contains_key(&TreeNodeId::Importer("../shared/analytics".to_string())));
}

#[test]
fn all_workspace_reverse_tree_does_not_deduplicate_importer_leaves() {
    let dir = tempfile::tempdir().unwrap();
    let lockfile = load_lockfile(
        dir.path(),
        r"lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      target:
        specifier: 1.0.0
        version: 1.0.0
      bridge:
        specifier: 1.0.0
        version: 1.0.0
packages:
  target@1.0.0:
    resolution: {integrity: sha512-lOLfrmtpmkreuw+9G/zcKnfJGnOPqBvvZqYOaklGJHfyEcEmuItDJee2bDIA9hRK8j0MiYbU5yHEMh0GKG/Ig==}
  bridge@1.0.0:
    resolution: {integrity: sha512-lOLfrmtpmkreuw+9G/zcKnfJGnOPqBvvZqYOaklGJHfyEcEmuItDJee2bDIA9hRK8j0MiYbU5yHEMh0GKG/Ig==}
snapshots:
  target@1.0.0: {}
  bridge@1.0.0:
    dependencies:
      target: 1.0.0
",
    );
    let env = mock_env(dir.path(), &lockfile);
    let graph = build_all_workspace_dependency_graph(
        &[TreeNodeId::Importer(".".to_string())],
        &BuildGraphOptions { lockfile: &lockfile, include: include_all(), only_projects: false },
        None,
    );
    let info = importer_info(&[(".", "consumer", "1.0.0")]);

    let trees = build_all(&env, &graph, &info, "target");

    assert_eq!(trees.len(), 1);
    let direct = trees[0]
        .dependents
        .iter()
        .find(|node| node.name == "consumer")
        .expect("find direct importer dependent");
    assert!(!direct.deduped);
    let bridge = trees[0]
        .dependents
        .iter()
        .find(|node| node.name == "bridge")
        .expect("find transitive package dependent");
    let indirect = bridge
        .dependents
        .as_ref()
        .and_then(|nodes| nodes.iter().find(|node| node.name == "consumer"))
        .expect("find transitive importer dependent");
    assert!(!indirect.deduped);
}

#[test]
fn linked_importer_matches_canonical_name_and_dependency_alias() {
    let dir = tempfile::tempdir().unwrap();
    let lockfile = load_lockfile(dir.path(), EXTERNAL_LINK_LOCKFILE);
    let env = mock_env(dir.path(), &lockfile);
    let roots = [TreeNodeId::Importer("apps/client".to_string())];
    let graph = build_all_workspace_dependency_graph(
        &roots,
        &BuildGraphOptions { lockfile: &lockfile, include: include_all(), only_projects: false },
        None,
    );
    let info = importer_info(&[
        ("apps/client", "client", "1.0.0"),
        ("../shared/analytics", "@example/analytics", "2.0.0"),
    ]);

    for query in ["@example/analytics", "legacy-analytics"] {
        let trees = build_all(&env, &graph, &info, query);

        assert_eq!(trees.len(), 1);
        assert_eq!(trees[0].name, "@example/analytics");
        assert_eq!(trees[0].version, "2.0.0");
        assert_eq!(
            trees[0].path.as_deref(),
            Some(
                pacquet_fs::lexical_normalize(&dir.path().join("../shared/analytics"))
                    .to_string_lossy()
                    .as_ref(),
            ),
        );
        assert_eq!(trees[0].dependents.len(), 1);
        assert_eq!(trees[0].dependents[0].name, "client");
        assert_eq!(trees[0].dependents[0].dep_field, Some(DepField::Dependencies));
    }
}

#[test]
fn ordinary_reverse_tree_does_not_include_linked_importer() {
    let dir = tempfile::tempdir().unwrap();
    let lockfile = load_lockfile(dir.path(), EXTERNAL_LINK_LOCKFILE);
    let env = mock_env(dir.path(), &lockfile);
    let graph = build_all_workspace_dependency_graph(
        &[TreeNodeId::Importer("apps/client".to_string())],
        &BuildGraphOptions { lockfile: &lockfile, include: include_all(), only_projects: false },
        None,
    );
    let info = importer_info(&[
        ("apps/client", "client", "1.0.0"),
        ("../shared/analytics", "@example/analytics", "2.0.0"),
    ]);
    let search = Searcher::from_queries(&["@example/analytics".to_string()]).unwrap();

    let trees = build_dependents_tree(&BuildDependentsOptions {
        env: &env,
        graph: &graph,
        search: &search,
        importer_info: &info,
    });

    assert!(trees.is_empty());
}

#[test]
fn linked_importer_reverse_chain_includes_intermediate_workspace_project() {
    let dir = tempfile::tempdir().unwrap();
    let yaml = r"lockfileVersion: '9.0'
importers:
  apps/client:
    dependencies:
      bridge:
        specifier: workspace:*
        version: link:../../packages/bridge
  packages/bridge:
    dependencies:
      legacy-analytics:
        specifier: workspace:*
        version: link:../../../shared/analytics
  ../shared/analytics: {}
";
    let lockfile = load_lockfile(dir.path(), yaml);
    let env = mock_env(dir.path(), &lockfile);
    let graph = build_all_workspace_dependency_graph(
        &[TreeNodeId::Importer("apps/client".to_string())],
        &BuildGraphOptions { lockfile: &lockfile, include: include_all(), only_projects: false },
        None,
    );
    let info = importer_info(&[
        ("apps/client", "client", "1.0.0"),
        ("packages/bridge", "bridge", "1.1.0"),
        ("../shared/analytics", "@example/analytics", "2.0.0"),
    ]);

    let trees = build_all(&env, &graph, &info, "@example/analytics");

    assert_eq!(trees.len(), 1);
    assert_eq!(trees[0].dependents[0].name, "bridge");
    assert_eq!(trees[0].dependents[0].dep_field, Some(DepField::Dependencies));
    let transitive = trees[0].dependents[0].dependents.as_ref().unwrap();
    assert_eq!(transitive.len(), 1);
    assert_eq!(transitive[0].name, "client");
}

#[test]
fn linked_workspace_cycles_are_marked_without_unbounded_recursion() {
    let dir = tempfile::tempdir().unwrap();
    let yaml = r"lockfileVersion: '9.0'
importers:
  packages/client:
    dependencies:
      analytics:
        specifier: workspace:*
        version: link:../analytics
  packages/analytics:
    dependencies:
      client:
        specifier: workspace:*
        version: link:../client
";
    let lockfile = load_lockfile(dir.path(), yaml);
    let env = mock_env(dir.path(), &lockfile);
    let graph = build_all_workspace_dependency_graph(
        &[TreeNodeId::Importer("packages/client".to_string())],
        &BuildGraphOptions { lockfile: &lockfile, include: include_all(), only_projects: false },
        None,
    );
    let info = importer_info(&[
        ("packages/client", "client", "1.0.0"),
        ("packages/analytics", "analytics", "2.0.0"),
    ]);

    let trees = build_all(&env, &graph, &info, "analytics");

    assert_eq!(trees.len(), 1);
    assert_eq!(trees[0].dependents[0].name, "client");
    let circular = trees[0].dependents[0].dependents.as_ref().unwrap();
    assert_eq!(circular.len(), 1);
    assert_eq!(circular[0].name, "analytics");
    assert!(circular[0].circular);
}

#[test]
fn production_graph_excludes_development_only_linked_importer() {
    let dir = tempfile::tempdir().unwrap();
    let yaml = r"lockfileVersion: '9.0'
importers:
  apps/client:
    devDependencies:
      analytics:
        specifier: workspace:*
        version: link:../../../shared/analytics
  ../shared/analytics: {}
";
    let lockfile = load_lockfile(dir.path(), yaml);
    let env = mock_env(dir.path(), &lockfile);
    let info = importer_info(&[
        ("apps/client", "client", "1.0.0"),
        ("../shared/analytics", "@example/analytics", "2.0.0"),
    ]);
    let graph = build_all_workspace_dependency_graph(
        &[TreeNodeId::Importer("apps/client".to_string())],
        &BuildGraphOptions {
            lockfile: &lockfile,
            include: IncludedDependencies {
                dependencies: true,
                dev_dependencies: false,
                optional_dependencies: true,
            },
            only_projects: false,
        },
        None,
    );

    let trees = build_all(&env, &graph, &info, "@example/analytics");

    assert!(trees.is_empty());
}
