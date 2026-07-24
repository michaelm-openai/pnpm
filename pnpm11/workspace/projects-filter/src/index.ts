import path from 'node:path'
import util from 'node:util'

import { createMatcher } from '@pnpm/config.matcher'
import type { Finder, ProjectRootDir, SupportedArchitectures } from '@pnpm/types'
import { type BaseProject, createProjectsGraph, type ProjectGraphNode } from '@pnpm/workspace.projects-graph'
import { findWorkspaceProjects, findWorkspaceRoots, type Project } from '@pnpm/workspace.projects-reader'
import { readWorkspaceManifest } from '@pnpm/workspace.workspace-manifest-reader'
import { isSubdir } from 'is-subdir'
import * as micromatch from 'micromatch'
import { difference, partition, pick } from 'ramda'

import { filterProjectsBySelectorObjectsFromDir } from './filterProjectsFromDir.js'
import { getChangedProjects } from './getChangedProjects.js'
import { parseProjectSelector, type ProjectSelector } from './parseProjectSelector.js'

export { filterProjectsBySelectorObjectsFromDir, parseProjectSelector, type ProjectSelector }
export { getChangedProjects } from './getChangedProjects.js'

export interface WorkspaceFilter {
  filter: string
  followProdDepsOnly: boolean
}

export interface ProjectGraph<Pkg extends BaseProject> {
  [id: ProjectRootDir]: ProjectGraphNode<Pkg>
}

interface Graph {
  [nodeId: ProjectRootDir]: ProjectRootDir[]
}

interface FilteredGraph<Pkg extends BaseProject> {
  selectedProjectsGraph: ProjectGraph<Pkg>
  unmatchedFilters: string[]
}

export interface ReadProjectsResult {
  allProjects: Project[]
  allProjectsGraph: ProjectGraph<Project>
  selectedProjectsGraph: ProjectGraph<Project>
  prodAllProjectsGraph?: ProjectGraph<Project>
  prodOnlySelectedProjectDirs?: ProjectRootDir[]
}

export interface FilterProjectsOptions {
  allWorkspaces?: boolean
  linkWorkspacePackages?: boolean
  prefix: string
  workspaceDir: string
  testPattern?: string[]
  changedFilesIgnorePattern?: string[]
  useGlobDirFiltering?: boolean
  lockfileDir?: string
  modulesDir?: string
  virtualStoreDir?: string
  virtualStoreDirMaxLength?: number
  finders?: Record<string, Finder>
  sharedWorkspaceLockfile?: boolean
  resolveWorkspaceConfig?: (workspaceDir: string) => Promise<WorkspaceQueryConfig>
}

export interface WorkspaceQueryConfig {
  engineStrict?: boolean
  lockfileDir?: string
  modulesDir?: string
  nodeVersion?: string
  supportedArchitectures?: SupportedArchitectures
  virtualStoreDir?: string
  virtualStoreDirMaxLength?: number
  finders?: Record<string, Finder>
  sharedWorkspaceLockfile?: boolean
  linkWorkspacePackages?: boolean | 'deep'
}

export interface FilterProjectsFromDirResult extends FilterProjectsResult<Project> {
  allProjects: Project[]
  workspaceProjectContexts?: WorkspaceProjectContext[]
  skippedWorkspaceDirs?: Array<{ workspaceDir: string, error: Error }>
}

export interface WorkspaceProjectContext {
  workspaceDir: string
  lockfileDir: string
  projectDirs: ProjectRootDir[]
  selectedProjectDirs?: ProjectRootDir[]
  modulesDir?: string
  virtualStoreDir?: string
  virtualStoreDirMaxLength?: number
  finders?: Record<string, Finder>
}

interface DiscoveredWorkspaceProjects {
  rootDir: string
  lockfileDir: string
  hasConfiguredLockfileDir: boolean
  modulesDir?: string
  virtualStoreDir?: string
  virtualStoreDirMaxLength?: number
  finders?: Record<string, Finder>
  sharedWorkspaceLockfile: boolean
  linkWorkspacePackages?: boolean
  projects: Project[]
  error?: Error
}

type ChangedProjectsCache = Map<string, Promise<[ProjectRootDir[], ProjectRootDir[]]>>

interface AllWorkspaceProjectsGraph {
  graph: ProjectGraph<Project>
  projectGraphsByWorkspace: Map<string, ProjectGraph<Project>>
}

type FindWorkspaceFilterOptions = FilterProjectsOptions & {
  engineStrict?: boolean
  nodeVersion?: string
  patterns?: string[]
  supportedArchitectures?: SupportedArchitectures
}

export async function filterProjectsFromDir (
  workspaceDir: string,
  filter: WorkspaceFilter[],
  opts: FindWorkspaceFilterOptions
): Promise<FilterProjectsFromDirResult> {
  if (!opts.allWorkspaces) {
    const allProjects = await findWorkspaceProjects(workspaceDir, {
      engineStrict: opts?.engineStrict,
      patterns: opts.patterns,
      sharedWorkspaceLockfile: opts.sharedWorkspaceLockfile,
      nodeVersion: opts.nodeVersion,
      supportedArchitectures: opts.supportedArchitectures,
    })
    return {
      allProjects,
      ...(await filterProjects(allProjects, filter, opts)),
    }
  }

  const workspaceRoots = await findWorkspaceRoots(workspaceDir)
  const workspaceProjects: DiscoveredWorkspaceProjects[] = []

  for (const rootDir of workspaceRoots) {
    // eslint-disable-next-line no-await-in-loop
    workspaceProjects.push(await discoverWorkspaceProjects(rootDir, workspaceDir, opts))
  }
  const projectsByRootDir = new Map<ProjectRootDir, Project>()
  const workspaceProjectContexts: WorkspaceProjectContext[] = []

  for (const {
    rootDir,
    lockfileDir,
    modulesDir,
    virtualStoreDir,
    virtualStoreDirMaxLength,
    finders,
    projects,
    sharedWorkspaceLockfile,
    hasConfiguredLockfileDir,
  } of workspaceProjects) {
    if (sharedWorkspaceLockfile || hasConfiguredLockfileDir) {
      workspaceProjectContexts.push({
        workspaceDir: rootDir,
        lockfileDir,
        projectDirs: projects.map(({ rootDir: projectDir }) => projectDir),
        ...(modulesDir == null ? {} : { modulesDir }),
        ...(virtualStoreDir == null ? {} : { virtualStoreDir }),
        ...(virtualStoreDirMaxLength == null ? {} : { virtualStoreDirMaxLength }),
        ...(finders == null ? {} : { finders }),
      })
    }
    for (const project of projects) {
      if (!projectsByRootDir.has(project.rootDir)) {
        projectsByRootDir.set(project.rootDir, project)
      }
      if (!sharedWorkspaceLockfile && !hasConfiguredLockfileDir) {
        workspaceProjectContexts.push({
          workspaceDir: rootDir,
          lockfileDir: project.rootDir,
          projectDirs: [project.rootDir],
          ...(modulesDir == null ? {} : { modulesDir }),
          ...(virtualStoreDir == null ? {} : { virtualStoreDir }),
          ...(virtualStoreDirMaxLength == null ? {} : { virtualStoreDirMaxLength }),
          ...(finders == null ? {} : { finders }),
        })
      }
    }
  }

  const allProjects = Array.from(projectsByRootDir.values())
  const { selectedProjectDirsByWorkspace, ...filteredProjects } =
    await filterAllWorkspaceProjects(workspaceProjects, allProjects, filter, opts)
  if (selectedProjectDirsByWorkspace != null) {
    for (const context of workspaceProjectContexts) {
      const selectedProjectDirs = selectedProjectDirsByWorkspace.get(context.workspaceDir)
      context.selectedProjectDirs = context.projectDirs.filter((projectDir) =>
        selectedProjectDirs?.has(projectDir)
      )
    }
  }
  return {
    allProjects,
    workspaceProjectContexts,
    skippedWorkspaceDirs: workspaceProjects.flatMap(({ rootDir, error }) =>
      error == null ? [] : [{ workspaceDir: rootDir, error }]
    ),
    ...filteredProjects,
  }
}

async function discoverWorkspaceProjects (
  rootDir: string,
  workspaceDir: string,
  opts: FindWorkspaceFilterOptions
): Promise<DiscoveredWorkspaceProjects> {
  try {
    const isRootWorkspace = rootDir === workspaceDir
    const workspaceManifest = await readWorkspaceManifest(rootDir)
    const manifestSettings = workspaceManifest as WorkspaceQueryConfig | undefined
    const workspaceConfig = isRootWorkspace
      ? opts
      : await opts.resolveWorkspaceConfig?.(rootDir) ?? manifestSettings
    const sharedWorkspaceLockfile = isRootWorkspace
      ? opts.sharedWorkspaceLockfile !== false
      : workspaceConfig?.sharedWorkspaceLockfile !== false
    const ownerLockfileDir = isRootWorkspace
      ? opts.lockfileDir
      : workspaceConfig?.lockfileDir
    const configuredModulesDir = isRootWorkspace
      ? opts.modulesDir
      : workspaceConfig?.modulesDir
    const configuredVirtualStoreDir = isRootWorkspace
      ? opts.virtualStoreDir
      : workspaceConfig?.virtualStoreDir

    return {
      rootDir,
      lockfileDir: ownerLockfileDir == null ? rootDir : path.resolve(rootDir, ownerLockfileDir),
      hasConfiguredLockfileDir: ownerLockfileDir != null,
      modulesDir: !sharedWorkspaceLockfile && configuredModulesDir != null
        ? path.resolve(rootDir, configuredModulesDir)
        : configuredModulesDir,
      virtualStoreDir: !sharedWorkspaceLockfile && configuredVirtualStoreDir != null
        ? path.resolve(rootDir, configuredVirtualStoreDir)
        : configuredVirtualStoreDir,
      virtualStoreDirMaxLength: isRootWorkspace
        ? opts.virtualStoreDirMaxLength
        : workspaceConfig?.virtualStoreDirMaxLength,
      finders: isRootWorkspace
        ? opts.finders
        : workspaceConfig?.finders,
      sharedWorkspaceLockfile,
      linkWorkspacePackages: isRootWorkspace
        ? opts.linkWorkspacePackages
        : workspaceConfig?.linkWorkspacePackages === 'deep'
          ? true
          : workspaceConfig?.linkWorkspacePackages ?? false,
      projects: await findWorkspaceProjects(rootDir, {
        engineStrict: isRootWorkspace ? opts.engineStrict : workspaceConfig?.engineStrict,
        patterns: isRootWorkspace
          ? opts.patterns ?? workspaceManifest?.packages ?? ['.']
          : workspaceManifest?.packages ?? ['.'],
        sharedWorkspaceLockfile,
        nodeVersion: isRootWorkspace ? opts.nodeVersion : workspaceConfig?.nodeVersion,
        supportedArchitectures: isRootWorkspace
          ? opts.supportedArchitectures
          : workspaceConfig?.supportedArchitectures,
      }),
    }
  } catch (error: unknown) {
    if (rootDir === workspaceDir) throw error

    return {
      rootDir,
      lockfileDir: rootDir,
      hasConfiguredLockfileDir: false,
      sharedWorkspaceLockfile: true,
      projects: [],
      error: util.types.isNativeError(error) ? error : new Error(String(error)),
    }
  }
}

async function filterAllWorkspaceProjects (
  workspaceProjects: DiscoveredWorkspaceProjects[],
  allProjects: Project[],
  filters: WorkspaceFilter[],
  opts: FilterProjectsOptions
): Promise<FilterProjectsResult<Project> & {
  selectedProjectDirsByWorkspace?: Map<string, Set<ProjectRootDir>>
}> {
  const selectors = filters.map(({ filter, followProdDepsOnly }) => ({
    ...parseProjectSelector(filter, opts.prefix),
    followProdDepsOnly,
  }))
  const [prodSelectors, allSelectors] = partition(({ followProdDepsOnly }) => !!followProdDepsOnly, selectors)
  const {
    graph: allProjectsGraph,
    projectGraphsByWorkspace,
  } = createAllWorkspaceProjectsGraph(workspaceProjects, allProjects, {
    linkWorkspacePackages: opts.linkWorkspacePackages,
  })

  if (allSelectors.length === 0 && prodSelectors.length === 0) {
    return { allProjectsGraph, selectedProjectsGraph: allProjectsGraph, unmatchedFilters: [] }
  }

  const filterOptions = {
    workspaceDir: opts.workspaceDir,
    testPattern: opts.testPattern,
    changedFilesIgnorePattern: opts.changedFilesIgnorePattern,
    useGlobDirFiltering: opts.useGlobDirFiltering,
    changedProjectsCache: selectors.some(({ diff }) => diff != null)
      ? new Map<string, Promise<[ProjectRootDir[], ProjectRootDir[]]>>()
      : undefined,
  }
  const filteredGraph = allSelectors.length === 0
    ? undefined
    : await filterWorkspaceProjects(allProjectsGraph, allSelectors, filterOptions)
  const prodWorkspaceGraphs = prodSelectors.length === 0
    ? undefined
    : createAllWorkspaceProjectsGraph(workspaceProjects, allProjects, {
      ignoreDevDeps: true,
      linkWorkspacePackages: opts.linkWorkspacePackages,
    })
  const prodAllProjectsGraph = prodWorkspaceGraphs?.graph
  const prodFilteredGraph = prodAllProjectsGraph == null
    ? undefined
    : await filterWorkspaceProjects(prodAllProjectsGraph, prodSelectors, filterOptions)
  const validWorkspaceProjects = workspaceProjects.filter(({ error }) => error == null)
  const ownerSelections = await Promise.all(validWorkspaceProjects.map(async (workspace) => {
    const projectDirs = new Set(workspace.projects.map(({ rootDir }) => rootDir))
    const workspaceGraph = createWorkspaceSelectionGraph(
      workspace,
      allProjectsGraph,
      projectGraphsByWorkspace
    )
    const workspaceFilteredGraph = allSelectors.length === 0
      ? undefined
      : workspaceGraph === allProjectsGraph
        ? filteredGraph
        : await filterWorkspaceProjects(workspaceGraph, allSelectors, filterOptions)
    const workspaceProdGraph = prodWorkspaceGraphs == null
      ? undefined
      : createWorkspaceSelectionGraph(
        workspace,
        prodWorkspaceGraphs.graph,
        prodWorkspaceGraphs.projectGraphsByWorkspace
      )
    const workspaceProdFilteredGraph = workspaceProdGraph == null
      ? undefined
      : workspaceProdGraph === prodAllProjectsGraph
        ? prodFilteredGraph
        : await filterWorkspaceProjects(workspaceProdGraph, prodSelectors, filterOptions)

    const regular = (Object.keys(workspaceFilteredGraph?.selectedProjectsGraph ?? {}) as ProjectRootDir[])
      .filter((projectDir) => projectDirs.has(projectDir))
    const production = (Object.keys(workspaceProdFilteredGraph?.selectedProjectsGraph ?? {}) as ProjectRootDir[])
      .filter((projectDir) => projectDirs.has(projectDir))

    return {
      workspaceDir: workspace.rootDir,
      regular,
      production,
    }
  }))
  const regularSelectedProjectDirs = new Set(ownerSelections.flatMap(({ regular }) => regular))
  const prodSelectedProjectDirs = new Set(ownerSelections.flatMap(({ production }) => production))
  const selectedProjectDirsByWorkspace = new Map(ownerSelections.map((selection) => [
    selection.workspaceDir,
    new Set([...selection.regular, ...selection.production]),
  ]))

  return {
    allProjectsGraph,
    selectedProjectsGraph: {
      ...pick(Array.from(prodSelectedProjectDirs), prodAllProjectsGraph ?? {}),
      ...pick(Array.from(regularSelectedProjectDirs), allProjectsGraph),
    },
    selectedProjectDirsByWorkspace,
    ...(prodAllProjectsGraph == null
      ? {}
      : {
        prodAllProjectsGraph,
        prodOnlySelectedProjectDirs: Array.from(prodSelectedProjectDirs)
          .filter((projectDir) => !regularSelectedProjectDirs.has(projectDir)),
      }),
    unmatchedFilters: [
      ...(prodFilteredGraph?.unmatchedFilters ?? []),
      ...(filteredGraph?.unmatchedFilters ?? []),
    ],
  }
}

function createWorkspaceSelectionGraph (
  workspace: DiscoveredWorkspaceProjects,
  allProjectsGraph: ProjectGraph<Project>,
  projectGraphsByWorkspace: Map<string, ProjectGraph<Project>>
): ProjectGraph<Project> {
  const workspaceGraph = projectGraphsByWorkspace.get(workspace.rootDir)
  if (workspaceGraph == null) return allProjectsGraph

  let graph: ProjectGraph<Project> | undefined

  for (const [projectDir, workspaceNode] of Object.entries(workspaceGraph)) {
    const projectRootDir = projectDir as ProjectRootDir
    const globalDependencies = new Set(allProjectsGraph[projectRootDir].dependencies)
    if (workspaceNode.dependencies.length === globalDependencies.size &&
      workspaceNode.dependencies.every((dependency: ProjectRootDir) => globalDependencies.has(dependency))) {
      continue
    }

    graph ??= { ...allProjectsGraph }
    graph[projectRootDir] = workspaceNode
  }

  return graph ?? allProjectsGraph
}

function createAllWorkspaceProjectsGraph (
  workspaceProjects: DiscoveredWorkspaceProjects[],
  allProjects: Project[],
  opts: {
    ignoreDevDeps?: boolean
    linkWorkspacePackages?: boolean
  }
): AllWorkspaceProjectsGraph {
  const projectsByDirectory = new Map<string, Project>()
  const graph: ProjectGraph<Project> = {}
  const projectGraphsByWorkspace = new Map<string, ProjectGraph<Project>>()

  for (const project of allProjects) {
    projectsByDirectory.set(path.resolve(project.rootDir), project)
    projectsByDirectory.set(path.resolve(project.rootDirRealPath), project)
    graph[project.rootDir] = { dependencies: [], package: project }
  }

  for (const { rootDir, projects, linkWorkspacePackages } of workspaceProjects) {
    const workspaceGraph = createProjectsGraph(projects, {
      ...opts,
      linkWorkspacePackages: linkWorkspacePackages ?? opts.linkWorkspacePackages,
    }).graph
    const ownerGraph: ProjectGraph<Project> = {}

    for (const [projectDir, node] of Object.entries(workspaceGraph)) {
      const projectRootDir = projectDir as ProjectRootDir
      const dependencies = new Set(node.dependencies)

      const manifestDependencies = {
        ...node.package.manifest.peerDependencies,
        ...(!opts.ignoreDevDeps && node.package.manifest.devDependencies),
        ...node.package.manifest.optionalDependencies,
        ...node.package.manifest.dependencies,
      }

      for (const specifier of Object.values(manifestDependencies)) {
        if (typeof specifier !== 'string') continue
        const separator = specifier.indexOf(':')
        if (separator === -1) continue
        const protocol = specifier.slice(0, separator)
        if (protocol !== 'file' && protocol !== 'link') continue
        const dependency = projectsByDirectory.get(path.resolve(projectRootDir, specifier.slice(separator + 1)))
        if (dependency != null) dependencies.add(dependency.rootDir)
      }

      const ownerNode = { dependencies: Array.from(dependencies), package: node.package }
      ownerGraph[projectRootDir] = ownerNode
      graph[projectRootDir] = {
        dependencies: Array.from(new Set([
          ...graph[projectRootDir].dependencies,
          ...ownerNode.dependencies,
        ])),
        package: node.package,
      }
    }

    projectGraphsByWorkspace.set(rootDir, ownerGraph)
  }

  return { graph, projectGraphsByWorkspace }
}

export interface FilterProjectsResult<Pkg extends BaseProject> {
  allProjectsGraph: ProjectGraph<Pkg>
  selectedProjectsGraph: ProjectGraph<Pkg>
  /**
   * The prod-pruned full graph, set when prod-only filters (`--filter-prod`) are
   * used. The recursive-command sorter resolves prod-only selected projects
   * through it so transitive prod dependencies are honored without reintroducing
   * the dev edges the filter dropped.
   */
  prodAllProjectsGraph?: ProjectGraph<Pkg>
  prodOnlySelectedProjectDirs?: ProjectRootDir[]
  unmatchedFilters: string[]
}

export async function filterProjects<Pkg extends BaseProject> (
  projects: Pkg[],
  filter: WorkspaceFilter[],
  opts: FilterProjectsOptions
): Promise<FilterProjectsResult<Pkg>> {
  const projectSelectors = filter.map(({ filter: f, followProdDepsOnly }) => ({ ...parseProjectSelector(f, opts.prefix), followProdDepsOnly }))

  return filterProjectsBySelectorObjects(projects, projectSelectors, opts)
}

export async function filterProjectsBySelectorObjects<Pkg extends BaseProject> (
  projects: Pkg[],
  projectSelectors: ProjectSelector[],
  opts: {
    linkWorkspacePackages?: boolean
    workspaceDir: string
    testPattern?: string[]
    changedFilesIgnorePattern?: string[]
    useGlobDirFiltering?: boolean
  }
): Promise<{
  allProjectsGraph: ProjectGraph<Pkg>
  selectedProjectsGraph: ProjectGraph<Pkg>
  prodAllProjectsGraph?: ProjectGraph<Pkg>
  prodOnlySelectedProjectDirs?: ProjectRootDir[]
  unmatchedFilters: string[]
}> {
  const [prodProjectSelectors, allProjectSelectors] = partition(({ followProdDepsOnly }) => !!followProdDepsOnly, projectSelectors)

  if ((allProjectSelectors.length > 0) || (prodProjectSelectors.length > 0)) {
    let filteredGraph: FilteredGraph<Pkg> | undefined
    const { graph } = createProjectsGraph<Pkg>(projects, { linkWorkspacePackages: opts.linkWorkspacePackages })

    if (allProjectSelectors.length > 0) {
      filteredGraph = await filterWorkspaceProjects(graph, allProjectSelectors, {
        workspaceDir: opts.workspaceDir,
        testPattern: opts.testPattern,
        changedFilesIgnorePattern: opts.changedFilesIgnorePattern,
        useGlobDirFiltering: opts.useGlobDirFiltering,
      })
    }

    let prodFilteredGraph: FilteredGraph<Pkg> | undefined
    let prodGraph: ProjectGraph<Pkg> | undefined

    if (prodProjectSelectors.length > 0) {
      prodGraph = createProjectsGraph<Pkg>(projects, { ignoreDevDeps: true, linkWorkspacePackages: opts.linkWorkspacePackages }).graph
      prodFilteredGraph = await filterWorkspaceProjects(prodGraph, prodProjectSelectors, {
        workspaceDir: opts.workspaceDir,
        testPattern: opts.testPattern,
        changedFilesIgnorePattern: opts.changedFilesIgnorePattern,
        useGlobDirFiltering: opts.useGlobDirFiltering,
      })
    }
    let prodOnlySelectedProjectDirs: ProjectRootDir[] | undefined
    if (prodFilteredGraph != null) {
      const regularSelectedProjectDirs = new Set(Object.keys(filteredGraph?.selectedProjectsGraph ?? {}) as ProjectRootDir[])
      prodOnlySelectedProjectDirs = (Object.keys(prodFilteredGraph.selectedProjectsGraph) as ProjectRootDir[])
        .filter((projectDir) => !regularSelectedProjectDirs.has(projectDir))
    }

    return {
      allProjectsGraph: graph,
      selectedProjectsGraph: {
        ...prodFilteredGraph?.selectedProjectsGraph,
        ...filteredGraph?.selectedProjectsGraph,
      },
      prodAllProjectsGraph: prodGraph,
      prodOnlySelectedProjectDirs,
      unmatchedFilters: [
        ...(prodFilteredGraph !== undefined ? prodFilteredGraph.unmatchedFilters : []),
        ...(filteredGraph !== undefined ? filteredGraph.unmatchedFilters : []),
      ],
    }
  } else {
    const { graph } = createProjectsGraph<Pkg>(projects, { linkWorkspacePackages: opts.linkWorkspacePackages })
    return { allProjectsGraph: graph, selectedProjectsGraph: graph, unmatchedFilters: [] }
  }
}

export async function filterWorkspaceProjects<Pkg extends BaseProject> (
  projectsGraph: ProjectGraph<Pkg>,
  projectSelectors: ProjectSelector[],
  opts: {
    workspaceDir: string
    testPattern?: string[]
    changedFilesIgnorePattern?: string[]
    useGlobDirFiltering?: boolean
    changedProjectsCache?: ChangedProjectsCache
  }
): Promise<{
  selectedProjectsGraph: ProjectGraph<Pkg>
  unmatchedFilters: string[]
}> {
  const [excludeSelectors, includeSelectors] = partition<ProjectSelector>(
    (selector: ProjectSelector) => selector.exclude === true,
    projectSelectors
  )
  const fg = _filterGraph.bind(null, projectsGraph, opts)
  const include = includeSelectors.length === 0
    ? { selected: Object.keys(projectsGraph), unmatchedFilters: [] }
    : await fg(includeSelectors)
  const exclude = await fg(excludeSelectors)
  return {
    selectedProjectsGraph: pick(
      difference(include.selected, exclude.selected) as ProjectRootDir[],
      projectsGraph
    ),
    unmatchedFilters: [...include.unmatchedFilters, ...exclude.unmatchedFilters],
  }
}

async function _filterGraph<Pkg extends BaseProject> (
  projectsGraph: ProjectGraph<Pkg>,
  opts: {
    workspaceDir: string
    testPattern?: string[]
    changedFilesIgnorePattern?: string[]
    useGlobDirFiltering?: boolean
    changedProjectsCache?: ChangedProjectsCache
  },
  projectSelectors: ProjectSelector[]
): Promise<{
  selected: ProjectRootDir[]
  unmatchedFilters: string[]
}> {
  const cherryPickedProjects = [] as ProjectRootDir[]
  const walkedDependencies = new Set<ProjectRootDir>()
  const walkedDependents = new Set<ProjectRootDir>()
  const walkedDependentsDependencies = new Set<ProjectRootDir>()
  const graph = projectsGraphToGraph(projectsGraph)
  const unmatchedFilters = [] as string[]
  let reversedGraph: Graph | undefined
  const matchProjectsByPath = opts.useGlobDirFiltering === true
    ? matchProjectsByGlob
    : matchProjectsByExactPath
  for (const selector of projectSelectors) {
    let entryProjects: ProjectRootDir[] | null = null
    if (selector.diff) {
      let ignoreDependentForProjects: ProjectRootDir[] = []
      const changedWorkspaceDir = selector.parentDir ?? opts.workspaceDir
      const cacheKey = JSON.stringify([selector.diff, changedWorkspaceDir])
      let changedProjects = opts.changedProjectsCache?.get(cacheKey)
      if (changedProjects == null) {
        changedProjects = getChangedProjects(
          Object.keys(projectsGraph) as ProjectRootDir[],
          selector.diff,
          {
            changedFilesIgnorePattern: opts.changedFilesIgnorePattern,
            testPattern: opts.testPattern,
            workspaceDir: changedWorkspaceDir,
          }
        )
        opts.changedProjectsCache?.set(cacheKey, changedProjects)
      }
      // eslint-disable-next-line no-await-in-loop
      ;[entryProjects, ignoreDependentForProjects] = await changedProjects
      selectEntries({
        ...selector,
        includeDependents: false,
      }, ignoreDependentForProjects)
    } else if (selector.parentDir) {
      entryProjects = matchProjectsByPath(projectsGraph, selector.parentDir)
    }
    if (selector.namePattern) {
      if (entryProjects == null) {
        entryProjects = matchProjects(projectsGraph, selector.namePattern)
      } else {
        entryProjects = matchProjects(pick(entryProjects, projectsGraph), selector.namePattern)
      }
    }

    if (entryProjects == null) {
      throw new Error(`Unsupported project selector: ${JSON.stringify(selector)}`)
    }

    if (entryProjects.length === 0) {
      if (selector.namePattern) {
        unmatchedFilters.push(selector.namePattern)
      }
      if (selector.parentDir) {
        unmatchedFilters.push(selector.parentDir)
      }
    }

    selectEntries(selector, entryProjects)
  }
  const walked = new Set([...walkedDependencies, ...walkedDependents, ...walkedDependentsDependencies])
  cherryPickedProjects.forEach((cherryPickedProject) => walked.add(cherryPickedProject))
  return {
    selected: Array.from(walked),
    unmatchedFilters,
  }

  function selectEntries (selector: ProjectSelector, entryProjects: ProjectRootDir[]) {
    if (selector.includeDependencies) {
      pickSubgraph(graph, entryProjects, walkedDependencies, { includeRoot: !selector.excludeSelf })
    }
    if (selector.includeDependents) {
      if (reversedGraph == null) {
        reversedGraph = reverseGraph(graph)
      }
      pickSubgraph(reversedGraph, entryProjects, walkedDependents, { includeRoot: !selector.excludeSelf })
    }

    if (selector.includeDependencies && selector.includeDependents) {
      pickSubgraph(graph, Array.from(walkedDependents), walkedDependentsDependencies, { includeRoot: false })
    }

    if (!selector.includeDependencies && !selector.includeDependents) {
      cherryPickedProjects.push(...entryProjects)
    }
  }
}

function projectsGraphToGraph<Pkg extends BaseProject> (projectsGraph: ProjectGraph<Pkg>): Graph {
  const graph: Graph = {}
  for (const nodeId of Object.keys(projectsGraph) as ProjectRootDir[]) {
    graph[nodeId] = projectsGraph[nodeId].dependencies
  }
  return graph
}

function reverseGraph (graph: Graph): Graph {
  const reversedGraph: Graph = {}
  for (const dependentNodeId of Object.keys(graph) as ProjectRootDir[]) {
    for (const dependencyNodeId of graph[dependentNodeId]) {
      if (!reversedGraph[dependencyNodeId]) {
        reversedGraph[dependencyNodeId] = [dependentNodeId]
      } else {
        reversedGraph[dependencyNodeId].push(dependentNodeId)
      }
    }
  }
  return reversedGraph
}

function matchProjects<Pkg extends BaseProject> (
  graph: ProjectGraph<Pkg>,
  pattern: string
): ProjectRootDir[] {
  const match = createMatcher(pattern)
  const matches = (Object.keys(graph) as ProjectRootDir[]).filter((id) => graph[id].package.manifest.name && match(graph[id].package.manifest.name!))
  if (matches.length === 0 && !(pattern[0] === '@') && !pattern.includes('/')) {
    const scopedMatches = matchProjects(graph, `@*/${pattern}`)
    return scopedMatches.length !== 1 ? [] : scopedMatches
  }
  return matches
}

function matchProjectsByExactPath<Pkg extends BaseProject> (
  graph: ProjectGraph<Pkg>,
  pathStartsWith: string
): ProjectRootDir[] {
  return (Object.keys(graph) as ProjectRootDir[]).filter((parentDir) => isSubdir(pathStartsWith, parentDir))
}

function matchProjectsByGlob<Pkg extends BaseProject> (
  graph: ProjectGraph<Pkg>,
  pathStartsWith: string
): ProjectRootDir[] {
  const format = (str: string) => str.replace(/\/$/, '')
  const formattedFilter = pathStartsWith.replace(/\\/g, '/').replace(/\/$/, '')
  return (Object.keys(graph) as ProjectRootDir[]).filter((parentDir) => micromatch.default.isMatch(parentDir, formattedFilter, { format }))
}

function pickSubgraph (
  graph: Graph,
  nextNodeIds: ProjectRootDir[],
  walked: Set<ProjectRootDir>,
  opts: {
    includeRoot: boolean
  }
): void {
  for (const nextNodeId of nextNodeIds) {
    if (!walked.has(nextNodeId)) {
      if (opts.includeRoot) {
        walked.add(nextNodeId)
      }

      if (graph[nextNodeId]) pickSubgraph(graph, graph[nextNodeId], walked, { includeRoot: true })
    }
  }
}
