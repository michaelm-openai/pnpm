//! `pnpm why` — show the packages that depend on `<pkg>`.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
};

use clap::Args;
use pacquet_config::Config;
use pacquet_modules_yaml::IncludedDependencies;
use pacquet_workspace::Project;

use crate::{
    State,
    cli_args::{
        deps_tree::{
            build::{
                InstalledMetadata, LoadedState, WorkspaceProjectIndex, authorized_importer_dir,
                importer_root_ids, read_project_manifest,
            },
            dependents::{
                BuildDependentsOptions, ImporterInfo, build_all_workspace_dependents_tree,
                build_dependents_tree,
            },
            finders::{evaluate_finders, finder_candidates, resolve_finders},
            graph::{
                BuildGraphOptions, build_all_workspace_dependency_graph, build_dependency_graph,
            },
            search::Searcher,
        },
        list::{ReportAs, merge_workspace_outputs, print_output},
        recursive::{
            AutoExcludeRoot, WorkspaceQueryOptions, discover_all_workspace_projects,
            discover_workspace_projects, select_all_workspace_projects, select_recursive_projects,
            skip_incompatible_workspace_lockfile,
        },
    },
};

mod render;

use render::{
    RenderDependentsOptions, render_dependents_json, render_dependents_parseable,
    render_dependents_tree,
};

#[derive(Debug, Args)]
pub struct WhyArgs {
    pub packages: Vec<String>,

    /// Max display depth of the reverse dependency tree.
    #[clap(long)]
    pub depth: Option<usize>,

    /// Show extended information.
    #[clap(long)]
    pub long: bool,

    /// Show information in JSON format.
    #[clap(long)]
    pub json: bool,

    /// Show parseable output instead of tree view.
    #[clap(long)]
    pub parseable: bool,

    /// Read dependency information from the wanted lockfile without checking `node_modules`.
    #[clap(long)]
    pub lockfile_only: bool,

    /// Display only the dependency graph for packages in `dependencies`
    /// and `optionalDependencies`.
    #[clap(short = 'P', long = "prod")]
    pub production: bool,

    /// Display only the dependency graph for packages in `devDependencies`.
    #[clap(short = 'D', long)]
    pub dev: bool,

    /// Don't display packages from `optionalDependencies`.
    #[clap(long)]
    pub no_optional: bool,

    /// Exclude peer dependencies.
    ///
    /// Accepted but not applied, matching the TypeScript CLI: its `why`
    /// command declares the flag without forwarding it to the
    /// dependents-tree builder.
    #[clap(long)]
    pub exclude_peers: bool,

    /// Search by a finder function declared in `.pnpmfile.cjs`.
    #[clap(long = "find-by")]
    pub find_by: Vec<String>,
}

impl WhyArgs {
    pub async fn run(
        self,
        state: State,
        workspace_query: &WorkspaceQueryOptions<'_>,
    ) -> miette::Result<()> {
        self.validate_query()?;
        let lockfile_dir = state.lockfile_dir().to_path_buf();
        let project_dir = state
            .manifest
            .path()
            .parent()
            .expect("manifest path always has a parent dir")
            .to_path_buf();

        if state.config.all_workspaces {
            return self.run_all_workspaces(state.config, &project_dir, workspace_query).await;
        }

        let workspace_projects = if state.config.recursive {
            let workspace_root = state.config.workspace_dir.as_deref().unwrap_or(&project_dir);
            Some(discover_workspace_projects(workspace_root)?.0)
        } else {
            None
        };
        let project_dirs: Vec<PathBuf> = if let Some(projects) =
            workspace_projects.as_ref().filter(|_| state.config.recursive)
        {
            select_recursive_projects(
                projects,
                state.config,
                &project_dir,
                AutoExcludeRoot::Disabled,
            )?
            .selected
            .keys()
            .cloned()
            .collect()
        } else {
            vec![project_dir]
        };

        let output =
            self.render_workspace(state.config, &lockfile_dir, &project_dirs, None, false).await?;
        print_output(&output);
        Ok(())
    }

    pub async fn run_all_workspaces(
        self,
        config: &Config,
        project_dir: &Path,
        workspace_query: &WorkspaceQueryOptions<'_>,
    ) -> miette::Result<()> {
        self.validate_query()?;
        let workspace_root = config.workspace_dir.as_deref().unwrap_or(project_dir);
        let output = self
            .render_all_workspaces(config, workspace_root, project_dir, workspace_query)
            .await?;
        print_output(&output);
        Ok(())
    }

    fn validate_query(&self) -> miette::Result<()> {
        if self.packages.is_empty() && self.find_by.is_empty() {
            return Err(miette::miette!(
                code = "ERR_PNPM_MISSING_PACKAGE_NAME",
                "`pnpm why` requires the package name or --find-by=<finder-name>"
            ));
        }
        Ok(())
    }

    async fn render_all_workspaces(
        &self,
        config: &Config,
        workspace_root: &Path,
        project_dir: &Path,
        workspace_query: &WorkspaceQueryOptions<'_>,
    ) -> miette::Result<String> {
        let contexts =
            discover_all_workspace_projects(workspace_root, config, workspace_query).await?;
        let mut outputs = Vec::new();

        for context in &contexts {
            let selected = select_all_workspace_projects(context, project_dir)?;
            let mut grouped_projects: BTreeMap<PathBuf, Vec<PathBuf>> = BTreeMap::new();
            for project_dir in selected.selected.keys() {
                if context.contains_project(project_dir) {
                    grouped_projects
                        .entry(context.lockfile_dir(project_dir).to_path_buf())
                        .or_default()
                        .push(project_dir.clone());
                }
            }

            for (lockfile_dir, project_dirs) in grouped_projects {
                let config = context.config_for_lockfile(&lockfile_dir);
                let output = self
                    .render_workspace(
                        &config,
                        &lockfile_dir,
                        &project_dirs,
                        Some(&context.projects),
                        true,
                    )
                    .await;
                let output = match output {
                    Ok(output) => output,
                    Err(error)
                        if skip_incompatible_workspace_lockfile(
                            workspace_query,
                            workspace_root,
                            &context.workspace_dir,
                            &error,
                        ) =>
                    {
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                outputs.push((context.workspace_dir.clone(), output));
            }
        }

        merge_workspace_outputs(outputs, ReportAs::from_flags(self.json, self.parseable))
    }

    async fn render_workspace(
        &self,
        config: &Config,
        lockfile_dir: &Path,
        project_dirs: &[PathBuf],
        workspace_projects: Option<&[Project]>,
        include_linked_workspace_importers: bool,
    ) -> miette::Result<String> {
        let loaded = LoadedState::load(
            lockfile_dir,
            Some(config.modules_dir.as_path()),
            Some(config.virtual_store_dir.as_path()),
            self.lockfile_only,
            if self.lockfile_only { InstalledMetadata::Ignore } else { InstalledMetadata::Read },
        )?;
        let Some(env) = loaded.env(lockfile_dir, config.virtual_store_dir_max_length as usize)
        else {
            return Ok(String::new());
        };
        let lockfile = env.current_lockfile;
        let workspace_project_index = workspace_projects.map(WorkspaceProjectIndex::new);

        let mut importer_info: HashMap<String, ImporterInfo> = HashMap::new();
        let mut authorized_importer_ids = workspace_project_index.as_ref().map(|_| HashSet::new());
        for importer_id in lockfile.importers.keys() {
            // A key that cannot be safely joined (a malformed or
            // hostile lockfile) is never dereferenced; the raw key
            // still names the importer in the output.
            let importer_dir = authorized_importer_dir(
                lockfile_dir,
                importer_id,
                workspace_project_index.as_ref(),
            );
            if workspace_project_index.is_some() && importer_dir.is_none() {
                continue;
            }
            if let Some(importer_ids) = &mut authorized_importer_ids {
                importer_ids.insert(importer_id.as_str());
            }
            let manifest = importer_dir
                .map(|importer_dir| read_project_manifest(&importer_dir))
                .unwrap_or_default();
            let name = manifest.name.unwrap_or_else(|| {
                if importer_id == "." {
                    "the root project".to_string()
                } else {
                    importer_id.clone()
                }
            });
            importer_info.insert(
                importer_id.clone(),
                ImporterInfo { name, version: manifest.version.unwrap_or_default() },
            );
        }

        let include = {
            let has_both = self.production == self.dev;
            IncludedDependencies {
                dependencies: has_both || self.production,
                dev_dependencies: has_both || self.dev,
                optional_dependencies: !self.no_optional,
            }
        };

        let root_ids = importer_root_ids(lockfile, lockfile_dir, project_dirs);
        let graph_options = BuildGraphOptions { lockfile, include, only_projects: false };
        let graph = if include_linked_workspace_importers {
            build_all_workspace_dependency_graph(
                &root_ids,
                &graph_options,
                authorized_importer_ids.as_ref(),
            )
        } else {
            build_dependency_graph(&root_ids, &graph_options)
        };

        let mut searcher = Searcher::from_queries(&self.packages)?;
        if !self.find_by.is_empty() {
            let finders = resolve_finders(config, lockfile_dir, &self.find_by).await?;
            let candidates = finder_candidates(&env, &graph, workspace_project_index.as_ref());
            let results = evaluate_finders(&env, &finders, candidates).await?;
            searcher.set_finder_results(results);
        }

        let options = BuildDependentsOptions {
            env: &env,
            graph: &graph,
            search: &searcher,
            importer_info: &importer_info,
        };
        let trees = if include_linked_workspace_importers {
            build_all_workspace_dependents_tree(&options)
        } else {
            build_dependents_tree(&options)
        };

        let render_opts = RenderDependentsOptions { long: self.long, depth: self.depth };
        Ok(match ReportAs::from_flags(self.json, self.parseable) {
            ReportAs::Parseable => render_dependents_parseable(&trees, &render_opts),
            ReportAs::Json => render_dependents_json(&trees, &render_opts),
            ReportAs::Tree => render_dependents_tree(&trees, &render_opts),
        })
    }
}

#[cfg(test)]
mod tests;
