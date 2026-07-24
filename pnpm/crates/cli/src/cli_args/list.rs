//! `pnpm list` / `ls` / `ll` / `la` — list installed packages.

use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
};

use clap::Args;
use miette::IntoDiagnostic;
use pacquet_config::Config;
use pacquet_global::{ListReportAs, find_global_install_dirs, list_global_packages};
use pacquet_modules_yaml::IncludedDependencies;
use pacquet_workspace::Project;

use crate::cli_args::{
    deps_tree::{
        build::{
            BuildTreeOptions, DependenciesHierarchy, InstalledMetadata, LoadedState,
            WorkspaceProjectIndex, authorized_importer_dir, build_dependencies_tree,
            importer_root_ids,
        },
        finders::{evaluate_finders, finder_candidates, resolve_finders},
        get_tree::MaxDepth,
        graph::{BuildGraphOptions, build_all_workspace_dependency_graph, build_dependency_graph},
        search::Searcher,
    },
    recursive::{
        AutoExcludeRoot, WorkspaceQueryContext, WorkspaceQueryOptions,
        discover_all_workspace_projects, discover_workspace_projects,
        select_all_workspace_projects, select_recursive_projects,
        skip_incompatible_workspace_lockfile,
    },
};

pub(crate) mod render;

use render::{ProjectHierarchy, RenderParseableOptions, RenderTreeOptions};

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum RecursionLimit {
    ProjectsOnly,
    Levels(u32),
    Unlimited,
}

fn parse_depth(text: &str) -> Result<RecursionLimit, String> {
    if text.eq_ignore_ascii_case("Infinity") || text == "-1" {
        return Ok(if text == "-1" {
            RecursionLimit::ProjectsOnly
        } else {
            RecursionLimit::Unlimited
        });
    }
    let n: u32 = text
        .parse()
        .map_err(|_| format!("expected a non-negative integer, Infinity, or -1, got `{text}`"))?;
    Ok(RecursionLimit::Levels(n))
}

impl RecursionLimit {
    fn max_depth(self) -> MaxDepth {
        match self {
            RecursionLimit::ProjectsOnly => MaxDepth::Finite(0),
            RecursionLimit::Levels(levels) => MaxDepth::Finite(u64::from(levels)),
            RecursionLimit::Unlimited => MaxDepth::Unlimited,
        }
    }
}

#[derive(Debug, Args)]
pub struct ListArgs {
    pub packages: Vec<String>,

    #[clap(short = 'g', long)]
    pub global: bool,

    /// Show extended information.
    #[clap(long)]
    pub long: bool,

    /// Show information in JSON format.
    #[clap(long)]
    pub json: bool,

    /// Show parseable output instead of tree view.
    #[clap(long)]
    pub parseable: bool,

    /// Max display depth of the dependency tree. `0` lists direct
    /// dependencies only; `-1` lists projects only.
    #[clap(long, default_value = "0", value_parser = parse_depth, allow_hyphen_values = true)]
    pub depth: RecursionLimit,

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
    #[clap(long)]
    pub exclude_peers: bool,

    /// Display only dependencies that are also projects within the
    /// workspace.
    #[clap(long)]
    pub only_projects: bool,

    /// List packages from the lockfile only, without checking
    /// `node_modules`.
    #[clap(long)]
    pub lockfile_only: bool,

    /// Search by a finder function declared in `.pnpmfile.cjs`.
    #[clap(long = "find-by")]
    pub find_by: Vec<String>,
}

impl ListArgs {
    pub async fn run(
        self,
        config: &Config,
        dir: &Path,
        recursive: bool,
        workspace_query: &WorkspaceQueryOptions<'_>,
    ) -> miette::Result<()> {
        let output = if self.global {
            self.run_global(config).await?
        } else if recursive {
            self.run_recursive(config, dir, workspace_query).await?
        } else {
            let lockfile_dir = local_lockfile_dir(config, dir);
            self.render_projects(
                config,
                &[dir.to_path_buf()],
                &self.packages,
                &lockfile_dir,
                true,
                None,
            )
            .await?
        };
        print_output(&output);
        Ok(())
    }

    async fn run_global(&self, config: &Config) -> miette::Result<String> {
        let global_pkg_dir = config.global_pkg_dir.clone().ok_or_else(|| {
            miette::miette!(
                code = "ERR_PNPM_NO_GLOBAL_BIN_DIR",
                "Unable to find the global packages directory"
            )
        })?;

        if matches!(self.depth, RecursionLimit::Levels(n) if n > 0)
            || self.depth == RecursionLimit::Unlimited
        {
            let all_install_dirs =
                find_global_install_dirs(&global_pkg_dir, &[]).into_diagnostic()?;
            if all_install_dirs.len() == 1 {
                // Single global install: keep params so the search can
                // cover the whole tree, matching regular `pnpm ls`.
                let install_dir = all_install_dirs[0].clone();
                return self
                    .render_projects(
                        config,
                        std::slice::from_ref(&install_dir),
                        &self.packages,
                        &install_dir,
                        true,
                        None,
                    )
                    .await;
            }
            // Multiple installs — try to narrow to a single one via
            // params, matching against top-level aliases of each
            // install group.
            let matching_install_dirs =
                find_global_install_dirs(&global_pkg_dir, &self.packages).into_diagnostic()?;
            if matching_install_dirs.len() > 1
                || (matching_install_dirs.is_empty() && !all_install_dirs.is_empty())
            {
                return Err(miette::miette!(
                    code = "ERR_PNPM_GLOBAL_LS_DEPTH_NOT_SUPPORTED",
                    "Cannot list a merged dependency tree across multiple global packages. \
                     Each global package is installed in an isolated directory with its own lockfile, \
                     so transitive dependencies cannot be coherently merged. \
                     Filter to a single global package by its top-level name, or omit --depth."
                ));
            }
            if let [install_dir] = matching_install_dirs.as_slice() {
                // Params served their purpose of narrowing to a single
                // install group; passing them on would activate search
                // semantics, which prune the matched package's children.
                let install_dir = install_dir.clone();
                return self
                    .render_projects(
                        config,
                        std::slice::from_ref(&install_dir),
                        &[],
                        &install_dir,
                        true,
                        None,
                    )
                    .await;
            }
        }

        let report_as = self.report_as();
        list_global_packages(
            &global_pkg_dir,
            &self.packages,
            global_report_as(report_as),
            self.long,
        )
        .into_diagnostic()
    }

    async fn run_recursive(
        &self,
        config: &Config,
        dir: &Path,
        workspace_query: &WorkspaceQueryOptions<'_>,
    ) -> miette::Result<String> {
        let workspace_root = config.workspace_dir.clone().unwrap_or_else(|| dir.to_path_buf());
        if config.all_workspaces {
            return self.run_all_workspaces(config, dir, &workspace_root, workspace_query).await;
        }

        let (projects, _) = discover_workspace_projects(&workspace_root)?;
        let selection =
            select_recursive_projects(&projects, config, dir, AutoExcludeRoot::Disabled)?;
        let project_dirs: Vec<PathBuf> = selection.selected.keys().cloned().collect();

        let always_print_root_package = self.depth == RecursionLimit::ProjectsOnly;

        if config.shared_workspace_lockfile {
            return self
                .render_projects(
                    config,
                    &project_dirs,
                    &self.packages,
                    &workspace_root,
                    always_print_root_package,
                    None,
                )
                .await;
        }

        // Per-project lockfiles: each project renders independently
        // (with its own legend and summary).
        let mut outputs = Vec::new();
        for project_dir in project_dirs {
            let output = self
                .render_projects(
                    config,
                    std::slice::from_ref(&project_dir),
                    &self.packages,
                    &project_dir,
                    always_print_root_package,
                    None,
                )
                .await?;
            if !output.is_empty() {
                outputs.push(output);
            }
        }
        let joiner = if self.depth == RecursionLimit::ProjectsOnly { "\n" } else { "\n\n" };
        Ok(outputs.join(joiner))
    }

    async fn run_all_workspaces(
        &self,
        config: &Config,
        dir: &Path,
        workspace_root: &Path,
        workspace_query: &WorkspaceQueryOptions<'_>,
    ) -> miette::Result<String> {
        let contexts =
            discover_all_workspace_projects(workspace_root, config, workspace_query).await?;
        let mut outputs = Vec::new();
        let always_print_root_package = self.depth == RecursionLimit::ProjectsOnly;

        for context in &contexts {
            let selection = select_all_workspace_projects(context, dir)?;
            let mut grouped_projects: BTreeMap<PathBuf, Vec<PathBuf>> = BTreeMap::new();
            for project_dir in selection.selected.keys() {
                if context.contains_project(project_dir) {
                    grouped_projects
                        .entry(context.lockfile_dir(project_dir).to_path_buf())
                        .or_default()
                        .push(project_dir.clone());
                }
            }

            for (lockfile_dir, project_dirs) in grouped_projects {
                let output = self
                    .render_workspace_context(
                        context,
                        &project_dirs,
                        &lockfile_dir,
                        always_print_root_package,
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

        merge_workspace_outputs(outputs, self.report_as())
    }

    async fn render_workspace_context(
        &self,
        context: &WorkspaceQueryContext,
        project_dirs: &[PathBuf],
        lockfile_dir: &Path,
        always_print_root_package: bool,
    ) -> miette::Result<String> {
        let config = context.config_for_lockfile(lockfile_dir);
        self.render_projects(
            &config,
            project_dirs,
            &self.packages,
            lockfile_dir,
            always_print_root_package,
            Some(&context.projects),
        )
        .await
    }

    fn report_as(&self) -> ReportAs {
        ReportAs::from_flags(self.json, self.parseable)
    }

    fn include(&self) -> IncludedDependencies {
        let has_both = self.production == self.dev;
        IncludedDependencies {
            dependencies: has_both || self.production,
            dev_dependencies: has_both || self.dev,
            optional_dependencies: !self.no_optional,
        }
    }

    async fn render_projects(
        &self,
        config: &Config,
        project_dirs: &[PathBuf],
        params: &[String],
        lockfile_dir: &Path,
        always_print_root_package: bool,
        workspace_projects: Option<&[Project]>,
    ) -> miette::Result<String> {
        let mut hierarchies: Vec<(PathBuf, DependenciesHierarchy)> = Vec::new();
        if self.depth == RecursionLimit::ProjectsOnly {
            for project_dir in project_dirs {
                hierarchies.push((project_dir.clone(), DependenciesHierarchy::default()));
            }
        } else {
            let include = self.include();
            let searching = !params.is_empty() || !self.find_by.is_empty();
            let state = LoadedState::load(
                lockfile_dir,
                Some(config.modules_dir.as_path()),
                Some(config.virtual_store_dir.as_path()),
                self.lockfile_only,
                InstalledMetadata::Read,
            )?;

            if let Some(env) = state.env(lockfile_dir, config.virtual_store_dir_max_length as usize)
            {
                let workspace_project_index = workspace_projects.map(WorkspaceProjectIndex::new);
                let root_ids = importer_root_ids(env.current_lockfile, lockfile_dir, project_dirs);
                let graph_options = BuildGraphOptions {
                    lockfile: env.current_lockfile,
                    include,
                    only_projects: self.only_projects,
                };
                let graph = if let Some(projects) = workspace_project_index.as_ref() {
                    let authorized_importer_ids: HashSet<&str> = env
                        .current_lockfile
                        .importers
                        .keys()
                        .filter(|importer_id| {
                            authorized_importer_dir(lockfile_dir, importer_id, Some(projects))
                                .is_some()
                        })
                        .map(String::as_str)
                        .collect();
                    build_all_workspace_dependency_graph(
                        &root_ids,
                        &graph_options,
                        Some(&authorized_importer_ids),
                    )
                } else {
                    build_dependency_graph(&root_ids, &graph_options)
                };

                let searcher = if searching {
                    let mut searcher = Searcher::from_queries(params)?;
                    if !self.find_by.is_empty() {
                        let finders = resolve_finders(config, lockfile_dir, &self.find_by).await?;
                        let candidates =
                            finder_candidates(&env, &graph, workspace_project_index.as_ref());
                        let results = evaluate_finders(&env, &finders, candidates).await?;
                        searcher.set_finder_results(results);
                    }
                    Some(searcher)
                } else {
                    None
                };

                hierarchies = build_dependencies_tree(
                    &state,
                    &env,
                    &graph,
                    project_dirs,
                    &BuildTreeOptions {
                        lockfile_dir,
                        workspace_project_index: workspace_project_index.as_ref(),
                        depth: self.depth.max_depth(),
                        include,
                        exclude_peer_dependencies: self.exclude_peers,
                        only_projects: self.only_projects,
                        search: searcher.as_ref(),
                        show_deduped_search_matches: searcher.is_some(),
                        modules_dir_opt: Some(config.modules_dir.as_path()),
                    },
                )?;
            } else {
                for project_dir in project_dirs {
                    hierarchies.push((project_dir.clone(), DependenciesHierarchy::default()));
                }
            }
        }

        let projects: Vec<ProjectHierarchy> = hierarchies
            .into_iter()
            .map(|(project_dir, hierarchy)| {
                let manifest =
                    crate::cli_args::deps_tree::build::read_project_manifest(&project_dir);
                ProjectHierarchy {
                    name: manifest.name,
                    version: manifest.version,
                    private: manifest.private,
                    path: project_dir.to_string_lossy().into_owned(),
                    hierarchy,
                }
            })
            .collect();

        Ok(match self.report_as() {
            ReportAs::Tree => render::render_tree(
                &projects,
                &RenderTreeOptions {
                    always_print_root_package,
                    depth_above_projects_only: self.depth != RecursionLimit::ProjectsOnly,
                    long: self.long,
                    show_extraneous: false,
                    show_summary: true,
                },
            ),
            ReportAs::Parseable => render::render_parseable(
                &projects,
                &RenderParseableOptions { long: self.long, always_print_root_package },
            ),
            ReportAs::Json => render::render_json(&projects, self.long),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReportAs {
    Tree,
    Json,
    Parseable,
}

impl ReportAs {
    pub(crate) fn from_flags(json: bool, parseable: bool) -> Self {
        if parseable {
            Self::Parseable
        } else if json {
            Self::Json
        } else {
            Self::Tree
        }
    }
}

fn global_report_as(report_as: ReportAs) -> ListReportAs {
    match report_as {
        ReportAs::Tree => ListReportAs::Tree,
        ReportAs::Json => ListReportAs::Json,
        ReportAs::Parseable => ListReportAs::Parseable,
    }
}

/// The directory the lockfile is read from for a non-recursive `list`:
/// the workspace root under a shared workspace lockfile, the project
/// itself otherwise.
pub(crate) fn local_lockfile_dir(config: &Config, dir: &Path) -> PathBuf {
    if config.shared_workspace_lockfile {
        config.workspace_dir.clone().unwrap_or_else(|| dir.to_path_buf())
    } else {
        dir.to_path_buf()
    }
}

pub(crate) fn merge_workspace_outputs(
    outputs: Vec<(PathBuf, String)>,
    report_as: ReportAs,
) -> miette::Result<String> {
    if report_as == ReportAs::Json {
        let mut entries = Vec::new();
        for (workspace_dir, output) in outputs {
            if output.is_empty() {
                continue;
            }
            let mut workspace_entries =
                serde_json::from_str::<Vec<serde_json::Value>>(&output).into_diagnostic()?;
            for entry in &mut workspace_entries {
                if let Some(object) = entry.as_object_mut() {
                    object.insert(
                        "workspace".to_string(),
                        serde_json::Value::String(workspace_dir.to_string_lossy().into_owned()),
                    );
                }
            }
            entries.extend(workspace_entries);
        }
        return serde_json::to_string_pretty(&entries).into_diagnostic();
    }

    let joiner = if report_as == ReportAs::Parseable { "\n" } else { "\n\n" };
    Ok(outputs
        .into_iter()
        .map(|(_, output)| output)
        .filter(|output| !output.is_empty())
        .collect::<Vec<_>>()
        .join(joiner))
}

/// Print command output the way the TypeScript CLI does: nothing for an
/// empty string, exactly one trailing newline otherwise.
pub(crate) fn print_output(output: &str) {
    if output.is_empty() {
        return;
    }
    if output.ends_with('\n') {
        print!("{output}");
    } else {
        println!("{output}");
    }
}

#[cfg(test)]
mod tests;
