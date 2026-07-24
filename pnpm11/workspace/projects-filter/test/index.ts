import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { expect, test } from '@jest/globals'
import type { PnpmError } from '@pnpm/error'
import type { Finder, ProjectRootDir } from '@pnpm/types'
import { filterProjectsBySelectorObjects, filterProjectsFromDir, filterWorkspaceProjects, type ProjectGraph } from '@pnpm/workspace.projects-filter'
import type { BaseProject } from '@pnpm/workspace.projects-graph'
import { isCI } from 'ci-info'
import { safeExeca as execa } from 'execa'
import isWindows from 'is-windows'
import { omit } from 'ramda'
import { temporaryDirectory } from 'tempy'
import touchCB from 'touch'

import './parseProjectSelector.js'

const touch = promisify(touchCB)
const mkdir = promisify(fs.mkdir)

test.each([
  {
    description: 'includes production and development file references',
    followProdDepsOnly: false,
    expected: [
      'external-workspace-app',
      'nested-core-app',
      'nested-dev-app',
      'nested-local-remark-app',
      'nested-platform-app',
      'root-remark-app',
      'split-core-app',
    ],
  },
  {
    description: 'excludes development file references with production filters',
    followProdDepsOnly: true,
    expected: [
      'external-workspace-app',
      'nested-core-app',
      'nested-local-remark-app',
      'nested-platform-app',
      'root-remark-app',
      'split-core-app',
    ],
  },
])('all-workspaces reverse filtering $description', async ({ expected, followProdDepsOnly }) => {
  const workspaceDir = temporaryDirectory()
  const nestedWorkspaceDir = path.join(workspaceDir, 'nested')
  const splitWorkspaceDir = path.join(workspaceDir, 'split')
  const settingsOnlyWorkspaceDir = path.join(workspaceDir, 'settings-only')
  const invalidWorkspaceDir = path.join(workspaceDir, 'invalid')
  const manifests: Array<[string, Record<string, unknown>]> = [
    ['package.json', { name: 'root', version: '1.0.0' }],
    ['packages/core/package.json', { name: '@example/core', version: '1.0.0' }],
    ['packages/platform/package.json', { name: '@example/platform', version: '1.0.0' }],
    ['packages/remark/package.json', { name: '@example/remark', version: '1.0.0' }],
    ['packages/remark-app/package.json', {
      name: 'root-remark-app',
      version: '1.0.0',
      dependencies: { '@example/remark': 'workspace:*' },
    }],
    ['nested/package.json', { name: 'nested-root', version: '1.0.0' }],
    ['nested/apps/core/package.json', {
      name: 'nested-core-app',
      version: '1.0.0',
      dependencies: { '@example/core': 'file:../../../packages/core' },
    }],
    ['nested/apps/dev/package.json', {
      name: 'nested-dev-app',
      version: '1.0.0',
      devDependencies: { '@example/core': 'file:../../../packages/core' },
    }],
    ['nested/apps/platform/package.json', {
      name: 'nested-platform-app',
      version: '1.0.0',
      dependencies: { '@example/platform': 'file:../../../packages/platform' },
    }],
    ['nested/apps/remark/package.json', {
      name: '@example/remark',
      version: '2.0.0',
    }],
    ['nested/apps/remark-app/package.json', {
      name: 'nested-local-remark-app',
      version: '1.0.0',
      dependencies: { '@example/remark': 'workspace:*' },
    }],
    ['nested/apps/archive/package.json', {
      name: 'nested-archive-app',
      version: '1.0.0',
      dependencies: { '@example/core': 'file:../../../archives/core-1.0.0.tgz' },
    }],
    ['nested/apps/excluded/package.json', {
      name: 'nested-excluded-app',
      version: '1.0.0',
      dependencies: { '@example/core': 'file:../../../packages/core' },
    }],
    ['outside/package.json', {
      name: 'external-workspace-app',
      version: '1.0.0',
      dependencies: { '@example/core': 'workspace:*' },
    }],
    ['split/package.json', { name: 'split-root', version: '1.0.0' }],
    ['split/apps/core/package.json', {
      name: 'split-core-app',
      version: '1.0.0',
      dependencies: { '@example/core': 'file:../../../packages/core' },
    }],
    ['split/apps/workspace-protocol/package.json', {
      name: 'split-invalid-workspace-app',
      version: '1.0.0',
      dependencies: { '@example/core': 'workspace:../../../packages/core' },
    }],
    ['settings-only/package.json', { name: 'settings-only-root', version: '1.0.0' }],
    ['settings-only/unlisted/package.json', {
      name: 'settings-only-unlisted-app',
      version: '1.0.0',
      dependencies: { '@example/core': 'file:../../packages/core' },
    }],
  ]

  fs.mkdirSync(nestedWorkspaceDir, { recursive: true })
  fs.mkdirSync(splitWorkspaceDir, { recursive: true })
  fs.mkdirSync(settingsOnlyWorkspaceDir, { recursive: true })
  fs.mkdirSync(invalidWorkspaceDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n  - "!apps/excluded"\n  - ../outside\n  - ../packages/core\n')
  fs.writeFileSync(path.join(nestedWorkspaceDir, '.npmrc'), 'shared-workspace-lockfile = false\nlink-workspace-packages = true\nmodules-dir = ignored_modules\n')
  fs.writeFileSync(path.join(splitWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\nsharedWorkspaceLockfile: false\nmodulesDir: nested_modules\n')
  fs.writeFileSync(path.join(splitWorkspaceDir, '.npmrc'), 'shared-workspace-lockfile = true\nmodules-dir = ignored_modules\n')
  fs.writeFileSync(path.join(settingsOnlyWorkspaceDir, 'pnpm-workspace.yaml'), 'linkWorkspacePackages: true\n')
  fs.writeFileSync(path.join(invalidWorkspaceDir, 'pnpm-workspace.yaml'), 'packages: [\n')

  for (const [manifestPath, manifest] of manifests) {
    const absoluteManifestPath = path.join(workspaceDir, manifestPath)
    fs.mkdirSync(path.dirname(absoluteManifestPath), { recursive: true })
    fs.writeFileSync(absoluteManifestPath, JSON.stringify(manifest))
  }

  const result = await filterProjectsFromDir(workspaceDir, [
    { filter: '...^@example/core', followProdDepsOnly },
    { filter: '...^@example/platform', followProdDepsOnly },
    { filter: '...^@example/remark', followProdDepsOnly },
  ], {
    allWorkspaces: true,
    linkWorkspacePackages: false,
    prefix: workspaceDir,
    workspaceDir,
  })

  expect(Object.values(result.selectedProjectsGraph)
    .map(({ package: project }) => project.manifest.name)
    .sort()
  ).toStrictEqual(expected)
  expect(result.allProjectsGraph[path.join(nestedWorkspaceDir, 'apps/remark-app') as ProjectRootDir].dependencies)
    .toContain(path.join(nestedWorkspaceDir, 'apps/remark'))
  expect(result.allProjectsGraph[path.join(nestedWorkspaceDir, 'apps/remark-app') as ProjectRootDir].dependencies)
    .not.toContain(path.join(workspaceDir, 'packages/remark'))
  expect(result.workspaceProjectContexts).toEqual(expect.arrayContaining([
    expect.objectContaining({
      workspaceDir,
      lockfileDir: workspaceDir,
      projectDirs: expect.arrayContaining([path.join(workspaceDir, 'packages/core')]),
    }),
    expect.objectContaining({
      workspaceDir: nestedWorkspaceDir,
      lockfileDir: nestedWorkspaceDir,
      projectDirs: expect.arrayContaining([
        path.join(workspaceDir, 'packages/core'),
        path.join(workspaceDir, 'outside'),
        path.join(nestedWorkspaceDir, 'apps/core'),
      ]),
    }),
    expect.objectContaining({
      workspaceDir: splitWorkspaceDir,
      lockfileDir: path.join(splitWorkspaceDir, 'apps/core'),
      modulesDir: path.join(splitWorkspaceDir, 'nested_modules'),
      projectDirs: [path.join(splitWorkspaceDir, 'apps/core')],
    }),
    expect.objectContaining({
      workspaceDir: settingsOnlyWorkspaceDir,
      projectDirs: [settingsOnlyWorkspaceDir],
    }),
  ]))
  expect(result.allProjects.map(({ manifest }) => manifest.name)).not.toContain('nested-excluded-app')
  expect(result.allProjects.map(({ manifest }) => manifest.name)).not.toContain('settings-only-unlisted-app')
  expect(Object.values(result.selectedProjectsGraph)
    .map(({ package: project }) => project.manifest.name))
    .not.toContain('split-invalid-workspace-app')
  expect(result.skippedWorkspaceDirs).toStrictEqual([
    { workspaceDir: invalidWorkspaceDir, error: expect.any(Error) },
  ])
})

test('all-workspaces uses the effective config of each nested workspace', async () => {
  const workspaceDir = temporaryDirectory()
  const nestedWorkspaceDir = path.join(workspaceDir, 'nested')
  const nestedAppDir = path.join(nestedWorkspaceDir, 'apps/app')
  const nestedModulesDir = path.join(nestedWorkspaceDir, 'custom_modules')
  const nestedVirtualStoreDir = path.join(nestedWorkspaceDir, 'custom_virtual_store')
  const nestedFinder: Finder = ({ name }) => name === 'nested-app'

  fs.mkdirSync(nestedAppDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'root', version: '1.0.0' }))
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\nsharedWorkspaceLockfile: false\n')
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'package.json'), JSON.stringify({ name: 'nested-root', version: '1.0.0' }))
  fs.writeFileSync(path.join(nestedAppDir, 'package.json'), JSON.stringify({ name: 'nested-app', version: '1.0.0' }))

  const resolvedWorkspaceDirs: string[] = []
  const result = await filterProjectsFromDir(workspaceDir, [], {
    allWorkspaces: true,
    prefix: workspaceDir,
    workspaceDir,
    resolveWorkspaceConfig: async (rootDir) => {
      resolvedWorkspaceDirs.push(rootDir)
      return {
        lockfileDir: nestedWorkspaceDir,
        modulesDir: nestedModulesDir,
        virtualStoreDir: nestedVirtualStoreDir,
        virtualStoreDirMaxLength: 83,
        finders: { 'nested-finder': nestedFinder },
        sharedWorkspaceLockfile: true,
      }
    },
  })

  expect(resolvedWorkspaceDirs).toStrictEqual([nestedWorkspaceDir])
  expect(result.workspaceProjectContexts).toEqual(expect.arrayContaining([
    expect.objectContaining({
      workspaceDir: nestedWorkspaceDir,
      lockfileDir: nestedWorkspaceDir,
      modulesDir: nestedModulesDir,
      virtualStoreDir: nestedVirtualStoreDir,
      virtualStoreDirMaxLength: 83,
      finders: { 'nested-finder': nestedFinder },
      projectDirs: expect.arrayContaining([nestedWorkspaceDir, nestedAppDir]),
    }),
  ]))
})

test('all-workspaces resolves independently locked stores against their workspace owner', async () => {
  const workspaceDir = temporaryDirectory()
  const nestedWorkspaceDir = path.join(workspaceDir, 'nested')
  const nestedAppDir = path.join(nestedWorkspaceDir, 'apps/app')

  fs.mkdirSync(nestedAppDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'root', version: '1.0.0' }))
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'package.json'), JSON.stringify({ name: 'nested-root', version: '1.0.0' }))
  fs.writeFileSync(path.join(nestedAppDir, 'package.json'), JSON.stringify({ name: 'nested-app', version: '1.0.0' }))

  const result = await filterProjectsFromDir(workspaceDir, [], {
    allWorkspaces: true,
    prefix: workspaceDir,
    workspaceDir,
    resolveWorkspaceConfig: async () => ({
      sharedWorkspaceLockfile: false,
      modulesDir: 'custom_modules',
      virtualStoreDir: 'custom_modules/custom-store',
    }),
  })

  expect(result.workspaceProjectContexts).toEqual(expect.arrayContaining([
    expect.objectContaining({
      workspaceDir: nestedWorkspaceDir,
      lockfileDir: nestedAppDir,
      projectDirs: [nestedAppDir],
      modulesDir: path.join(nestedWorkspaceDir, 'custom_modules'),
      virtualStoreDir: path.join(nestedWorkspaceDir, 'custom_modules/custom-store'),
    }),
  ]))
})

test('all-workspaces preserves an explicit lockfile directory for independently locked workspaces', async () => {
  const workspaceDir = temporaryDirectory()
  const nestedWorkspaceDir = path.join(workspaceDir, 'nested')
  const nestedAppDir = path.join(nestedWorkspaceDir, 'apps/app')
  const nestedLockfileDir = path.join(nestedWorkspaceDir, 'custom-lockfiles')

  fs.mkdirSync(nestedAppDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'root', version: '1.0.0' }))
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'package.json'), JSON.stringify({ name: 'nested-root', version: '1.0.0' }))
  fs.writeFileSync(path.join(nestedAppDir, 'package.json'), JSON.stringify({ name: 'nested-app', version: '1.0.0' }))

  const result = await filterProjectsFromDir(workspaceDir, [], {
    allWorkspaces: true,
    prefix: workspaceDir,
    workspaceDir,
    resolveWorkspaceConfig: async () => ({
      sharedWorkspaceLockfile: false,
      lockfileDir: 'custom-lockfiles',
    }),
  })

  const nestedContexts = result.workspaceProjectContexts?.filter(({ workspaceDir: ownerDir }) =>
    ownerDir === nestedWorkspaceDir
  )
  expect(nestedContexts).toHaveLength(1)
  expect(nestedContexts).toEqual([
    expect.objectContaining({
      workspaceDir: nestedWorkspaceDir,
      lockfileDir: nestedLockfileDir,
      projectDirs: expect.arrayContaining([nestedWorkspaceDir, nestedAppDir]),
    }),
  ])
})

test('all-workspaces discovers nested projects using their owner engine configuration', async () => {
  const workspaceDir = temporaryDirectory()
  const nestedWorkspaceDir = path.join(workspaceDir, 'nested')
  const nestedAppDir = path.join(nestedWorkspaceDir, 'apps/app')

  fs.mkdirSync(nestedAppDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'root', version: '1.0.0' }))
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'package.json'), JSON.stringify({ name: 'nested-root', version: '1.0.0' }))
  fs.writeFileSync(path.join(nestedAppDir, 'package.json'), JSON.stringify({
    name: 'nested-app',
    version: '1.0.0',
    engines: { node: '>=99' },
  }))

  const result = await filterProjectsFromDir(workspaceDir, [], {
    allWorkspaces: true,
    engineStrict: true,
    nodeVersion: '20.0.0',
    prefix: workspaceDir,
    workspaceDir,
    resolveWorkspaceConfig: async () => ({
      engineStrict: false,
      nodeVersion: '20.0.0',
    }),
  })

  expect(result.allProjects.map(({ manifest }) => manifest.name)).toContain('nested-app')
  expect(result.skippedWorkspaceDirs).toEqual([])
})

test('a search root without a workspace manifest does not claim projects owned by nested workspaces', async () => {
  const workspaceDir = temporaryDirectory()
  const nestedWorkspaceDir = path.join(workspaceDir, 'nested')
  const nestedProjectDir = path.join(nestedWorkspaceDir, 'packages/app')

  fs.mkdirSync(nestedProjectDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({
    name: 'requested-root',
    version: '1.0.0',
  }))
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'package.json'), JSON.stringify({
    name: 'nested-root',
    version: '1.0.0',
  }))
  fs.writeFileSync(path.join(nestedProjectDir, 'package.json'), JSON.stringify({
    name: 'nested-app',
    version: '1.0.0',
  }))

  const result = await filterProjectsFromDir(workspaceDir, [], {
    allWorkspaces: true,
    prefix: workspaceDir,
    workspaceDir,
  })

  expect(result.workspaceProjectContexts).toEqual(expect.arrayContaining([
    expect.objectContaining({
      workspaceDir,
      projectDirs: [workspaceDir],
    }),
    expect.objectContaining({
      workspaceDir: nestedWorkspaceDir,
      projectDirs: expect.arrayContaining([nestedWorkspaceDir, nestedProjectDir]),
    }),
  ]))
  expect(result.workspaceProjectContexts
    ?.find(({ workspaceDir: owner }) => owner === workspaceDir)
    ?.projectDirs).not.toContain(nestedProjectDir)
})

test('all-workspaces preserves filter ownership for projects shared by multiple workspaces', async () => {
  const workspaceDir = temporaryDirectory()
  const nestedWorkspaceDir = path.join(workspaceDir, 'nested')
  const targetDir = path.join(workspaceDir, 'packages/target')
  const sharedProjectDir = path.join(workspaceDir, 'packages/shared')

  fs.mkdirSync(nestedWorkspaceDir, { recursive: true })
  fs.mkdirSync(targetDir, { recursive: true })
  fs.mkdirSync(sharedProjectDir, { recursive: true })
  fs.writeFileSync(path.join(workspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\nlinkWorkspacePackages: true\n')
  fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'root', version: '1.0.0' }))
  fs.writeFileSync(path.join(targetDir, 'package.json'), JSON.stringify({
    name: '@example/target',
    version: '1.0.0',
  }))
  fs.writeFileSync(path.join(sharedProjectDir, 'package.json'), JSON.stringify({
    name: 'shared-project',
    version: '1.0.0',
    dependencies: { '@example/target': '^1.0.0' },
  }))
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'pnpm-workspace.yaml'), [
    'packages:',
    '  - .',
    '  - ../packages/target',
    '  - ../packages/shared',
    'linkWorkspacePackages: false',
    '',
  ].join('\n'))
  fs.writeFileSync(path.join(nestedWorkspaceDir, 'package.json'), JSON.stringify({
    name: 'nested-root',
    version: '1.0.0',
  }))

  const result = await filterProjectsFromDir(workspaceDir, [{
    filter: '...^@example/target',
    followProdDepsOnly: false,
  }], {
    allWorkspaces: true,
    linkWorkspacePackages: true,
    prefix: workspaceDir,
    workspaceDir,
  })

  expect(Object.values(result.selectedProjectsGraph).map(({ package: project }) => project.manifest.name))
    .toStrictEqual(['shared-project'])
  const rootContext = result.workspaceProjectContexts?.find(({ workspaceDir: rootDir }) =>
    rootDir === workspaceDir
  )
  const nestedContext = result.workspaceProjectContexts?.find(({ workspaceDir: rootDir }) =>
    rootDir === nestedWorkspaceDir
  )
  expect(rootContext?.selectedProjectDirs).toContain(sharedProjectDir)
  expect(nestedContext?.projectDirs).toContain(sharedProjectDir)
  expect(nestedContext?.selectedProjectDirs).not.toContain(sharedProjectDir)
})

test.each([false, true])(
  'all-workspaces follows transitive links across workspace owners with production filtering %s',
  async (followProdDepsOnly) => {
    const workspaceDir = temporaryDirectory()
    const coreDir = path.join(workspaceDir, 'packages/core')
    const intermediateWorkspaceDir = path.join(workspaceDir, 'intermediate')
    const intermediateDir = path.join(intermediateWorkspaceDir, 'apps/intermediate')
    const consumerWorkspaceDir = path.join(workspaceDir, 'consumer')
    const consumerDir = path.join(consumerWorkspaceDir, 'apps/consumer')

    fs.mkdirSync(coreDir, { recursive: true })
    fs.mkdirSync(intermediateDir, { recursive: true })
    fs.mkdirSync(consumerDir, { recursive: true })
    fs.writeFileSync(path.join(workspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n')
    fs.writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({
      name: 'root',
      version: '1.0.0',
    }))
    fs.writeFileSync(path.join(coreDir, 'package.json'), JSON.stringify({
      name: '@example/core',
      version: '1.0.0',
    }))
    fs.writeFileSync(path.join(intermediateWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
    fs.writeFileSync(path.join(intermediateDir, 'package.json'), JSON.stringify({
      name: 'intermediate-app',
      version: '1.0.0',
      dependencies: { '@example/core': 'file:../../../packages/core' },
    }))
    fs.writeFileSync(path.join(consumerWorkspaceDir, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n')
    fs.writeFileSync(path.join(consumerDir, 'package.json'), JSON.stringify({
      name: 'consumer-app',
      version: '1.0.0',
      dependencies: { 'intermediate-app': 'file:../../../intermediate/apps/intermediate' },
    }))

    const result = await filterProjectsFromDir(workspaceDir, [{
      filter: '...^@example/core',
      followProdDepsOnly,
    }], {
      allWorkspaces: true,
      prefix: workspaceDir,
      workspaceDir,
    })

    expect(Object.values(result.selectedProjectsGraph)
      .map(({ package: project }) => project.manifest.name))
      .toEqual(expect.arrayContaining(['intermediate-app', 'consumer-app']))
    expect(result.workspaceProjectContexts).toEqual(expect.arrayContaining([
      expect.objectContaining({
        workspaceDir: intermediateWorkspaceDir,
        selectedProjectDirs: expect.arrayContaining([intermediateDir]),
      }),
      expect.objectContaining({
        workspaceDir: consumerWorkspaceDir,
        selectedProjectDirs: expect.arrayContaining([consumerDir]),
      }),
    ]))
  }
)

test('returns prod graph metadata for mixed regular and prod-only filters', async () => {
  const projectADir = '/workspace/project-a' as ProjectRootDir
  const projectBDir = '/workspace/project-b' as ProjectRootDir
  const projectCDir = '/workspace/project-c' as ProjectRootDir
  const projects: BaseProject[] = [
    {
      rootDir: projectADir,
      manifest: {
        name: 'project-a',
        version: '1.0.0',
        dependencies: { 'project-b': 'workspace:*' },
        devDependencies: { 'project-c': 'workspace:*' },
      },
    },
    {
      rootDir: projectBDir,
      manifest: {
        name: 'project-b',
        version: '1.0.0',
      },
    },
    {
      rootDir: projectCDir,
      manifest: {
        name: 'project-c',
        version: '1.0.0',
      },
    },
  ]

  const result = await filterProjectsBySelectorObjects(projects, [
    { namePattern: 'project-a', followProdDepsOnly: true },
    { namePattern: 'project-c' },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(result.selectedProjectsGraph)).toStrictEqual([projectADir, projectCDir])
  expect(result.selectedProjectsGraph[projectADir].dependencies).toStrictEqual([projectBDir])
  expect(result.prodAllProjectsGraph?.[projectADir].dependencies).toStrictEqual([projectBDir])
  expect(result.prodOnlySelectedProjectDirs).toStrictEqual([projectADir])
})

const PROJECTS_GRAPH: ProjectGraph<BaseProject> = {
  ['/packages/project-0' as ProjectRootDir]: {
    dependencies: ['/packages/project-1', '/project-5'] as ProjectRootDir[],
    package: {
      rootDir: '/packages/project-0' as ProjectRootDir,
      manifest: {
        name: 'project-0',
        version: '1.0.0',

        dependencies: {
          'is-positive': '1.0.0',
          'project-1': '1.0.0',
        },
      },
    },
  },
  ['/packages/project-1' as ProjectRootDir]: {
    dependencies: ['/project-2', '/project-4'] as ProjectRootDir[],
    package: {
      rootDir: '/packages/project-1' as ProjectRootDir,
      manifest: {
        name: 'project-1',
        version: '1.0.0',

        dependencies: {
          'is-positive': '1.0.0',
          'project-2': '1.0.0',
          'project-4': '1.0.0',
        },
      },
    },
  },
  ['/project-2' as ProjectRootDir]: {
    dependencies: [] as ProjectRootDir[],
    package: {
      rootDir: '/project-2' as ProjectRootDir,
      manifest: {
        name: 'project-2',
        version: '1.0.0',

        dependencies: {
          'is-negative': '1.0.0',
        },
      },
    },
  },
  ['/project-3' as ProjectRootDir]: {
    dependencies: [] as ProjectRootDir[],
    package: {
      rootDir: '/project-3' as ProjectRootDir,
      manifest: {
        name: 'project-3',
        version: '1.0.0',

        dependencies: {
          minimatch: '*',
        },
      },
    },
  },
  ['/project-4' as ProjectRootDir]: {
    dependencies: [] as ProjectRootDir[],
    package: {
      rootDir: '/project-4' as ProjectRootDir,
      manifest: {
        name: 'project-4',
        version: '1.0.0',

        dependencies: {
          'is-positive': '1.0.0',
        },
      },
    },
  },
  ['/project-5' as ProjectRootDir]: {
    dependencies: [] as ProjectRootDir[],
    package: {
      rootDir: '/project-5' as ProjectRootDir,
      manifest: {
        name: 'project-5',
        version: '1.0.0',

        dependencies: {
          'is-positive': '1.0.0',
        },
      },
    },
  },
  ['/project-5/packages/project-6' as ProjectRootDir]: {
    dependencies: [] as ProjectRootDir[],
    package: {
      rootDir: '/project-5/packages/project-6' as ProjectRootDir,
      manifest: {
        name: 'project-6',
        version: '1.0.0',

        dependencies: {
          'is-positive': '1.0.0',
        },
      },
    },
  },
}

test('reuses cached changed projects when filtering multiple workspace graphs', async () => {
  const workspaceDir = '/workspace'
  const changedProjectDir = '/project-2' as ProjectRootDir
  const changedProjectsCache = new Map<string, Promise<[ProjectRootDir[], ProjectRootDir[]]>>([
    [
      JSON.stringify(['cached-revision', workspaceDir]),
      Promise.resolve<[ProjectRootDir[], ProjectRootDir[]]>([[changedProjectDir], []]),
    ],
  ])
  const selectors = [{ diff: 'cached-revision', includeDependents: true }]

  const selections = await Promise.all([
    filterWorkspaceProjects(PROJECTS_GRAPH, selectors, { workspaceDir, changedProjectsCache }),
    filterWorkspaceProjects(PROJECTS_GRAPH, selectors, { workspaceDir, changedProjectsCache }),
  ])

  for (const { selectedProjectsGraph } of selections) {
    expect(Object.keys(selectedProjectsGraph)).toEqual(expect.arrayContaining([
      '/project-2',
      '/packages/project-1',
      '/packages/project-0',
    ]))
  }
  expect(changedProjectsCache.size).toBe(1)
})

test('select only package dependencies (excluding the package itself)', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: true,
      includeDependencies: true,
      namePattern: 'project-1',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/project-2', '/project-4'])
})

test('select package with dependencies', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      includeDependencies: true,
      namePattern: 'project-1',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/packages/project-1', '/project-2', '/project-4'])
})

test('select package with dependencies and dependents, including dependent dependencies', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: true,
      includeDependencies: true,
      includeDependents: true,
      namePattern: 'project-1',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/project-2', '/project-4', '/packages/project-0', '/packages/project-1', '/project-5'])
})

test('select package with dependents', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      includeDependents: true,
      namePattern: 'project-2',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/project-2', '/packages/project-1', '/packages/project-0'])
})

test('select dependents excluding package itself', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: true,
      includeDependents: true,
      namePattern: 'project-2',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/packages/project-1', '/packages/project-0'])
})

test('filter using two selectors: one selects dependencies another selects dependents', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: true,
      includeDependents: true,
      namePattern: 'project-2',
    },
    {
      excludeSelf: true,
      includeDependencies: true,
      namePattern: 'project-1',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/project-2', '/project-4', '/packages/project-1', '/packages/project-0'])
})

test('select just a package by name', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      namePattern: 'project-2',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/project-2'])
})

test('select package without specifying its scope', async () => {
  const PROJECTS_GRAPH: ProjectGraph<BaseProject> = {
    ['/packages/bar' as ProjectRootDir]: {
      dependencies: [],
      package: {
        rootDir: '/packages/bar' as ProjectRootDir,
        manifest: {
          name: '@foo/bar',
          version: '1.0.0',
        },
      },
    },
  }
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      namePattern: 'bar',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/packages/bar'])
})

test('when a scoped package with the same name exists, only pick the exact match', async () => {
  const PROJECTS_GRAPH: ProjectGraph<BaseProject> = {
    ['/packages/@foo/bar' as ProjectRootDir]: {
      dependencies: [],
      package: {
        rootDir: '/packages/@foo/bar' as ProjectRootDir,
        manifest: {
          name: '@foo/bar',
          version: '1.0.0',
        },
      },
    },
    ['/packages/bar' as ProjectRootDir]: {
      dependencies: [],
      package: {
        rootDir: '/packages/bar' as ProjectRootDir,
        manifest: {
          name: 'bar',
          version: '1.0.0',
        },
      },
    },
  }
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      namePattern: 'bar',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/packages/bar'])
})

test('when two scoped packages match the searched name, don\'t select any', async () => {
  const PROJECTS_GRAPH: ProjectGraph<BaseProject> = {
    ['/packages/@foo/bar' as ProjectRootDir]: {
      dependencies: [],
      package: {
        rootDir: '/packages/@foo/bar' as ProjectRootDir,
        manifest: {
          name: '@foo/bar',
          version: '1.0.0',
        },
      },
    },
    ['/packages/@types/bar' as ProjectRootDir]: {
      dependencies: [],
      package: {
        rootDir: '/packages/@types/bar' as ProjectRootDir,
        manifest: {
          name: '@types/bar',
          version: '1.0.0',
        },
      },
    },
  }
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      namePattern: 'bar',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual([])
})

test('select by parentDir', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      parentDir: '/packages',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/packages/project-0', '/packages/project-1'])
})

test('select by parentDir using glob', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      parentDir: '/packages/*',
    },
  ], { workspaceDir: process.cwd(), useGlobDirFiltering: true })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/packages/project-0', '/packages/project-1'])
})

test('select by parentDir using globstar', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      parentDir: '/project-5/**',
    },
  ], { workspaceDir: process.cwd(), useGlobDirFiltering: true })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/project-5', '/project-5/packages/project-6'])
})

test('select by parentDir with no glob', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      parentDir: '/project-5',
    },
  ], { workspaceDir: process.cwd(), useGlobDirFiltering: true })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/project-5'])
})

test('select changed packages', async () => {
  // This test fails on Appveyor due to environmental issues
  if (isCI && isWindows()) {
    return
  }

  const workspaceDir = temporaryDirectory() as ProjectRootDir
  await execa('git', ['init', '--initial-branch=main'], { cwd: workspaceDir })
  await execa('git', ['config', 'user.email', 'x@y.z'], { cwd: workspaceDir })
  await execa('git', ['config', 'user.name', 'xyz'], { cwd: workspaceDir })
  await execa('git', ['commit', '--allow-empty', '--allow-empty-message', '-m', '', '--no-gpg-sign'], { cwd: workspaceDir })

  const pkg1Dir = path.join(workspaceDir, 'package-1') as ProjectRootDir

  await mkdir(pkg1Dir)
  await touch(path.join(pkg1Dir, 'file1.js'))

  const pkg2Dir = path.join(workspaceDir, 'package-2') as ProjectRootDir

  await mkdir(pkg2Dir)
  await touch(path.join(pkg2Dir, 'file2.js'))

  const pkg3Dir = path.join(workspaceDir, 'package-3') as ProjectRootDir

  await mkdir(pkg3Dir)

  const pkgKorDir = path.join(workspaceDir, 'package-kor') as ProjectRootDir

  await mkdir(pkgKorDir)
  await touch(path.join(pkgKorDir, 'fileKor한글.js'))

  await execa('git', ['add', '.'], { cwd: workspaceDir })
  await execa('git', ['commit', '--allow-empty-message', '-m', '', '--no-gpg-sign'], { cwd: workspaceDir })

  const pkg20Dir = path.join(workspaceDir, 'package-20')

  const projectsGraph: ProjectGraph<BaseProject> = {
    [workspaceDir]: {
      dependencies: [],
      package: {
        rootDir: workspaceDir as ProjectRootDir,
        manifest: {
          name: 'root',
          version: '0.0.0',
        },
      },
    },
    [pkg1Dir]: {
      dependencies: [],
      package: {
        rootDir: pkg1Dir as ProjectRootDir,
        manifest: {
          name: 'package-1',
          version: '0.0.0',
        },
      },
    },
    [pkg2Dir]: {
      dependencies: [],
      package: {
        rootDir: pkg2Dir as ProjectRootDir,
        manifest: {
          name: 'package-2',
          version: '0.0.0',
        },
      },
    },
    [pkg3Dir]: {
      dependencies: [pkg2Dir],
      package: {
        rootDir: pkg3Dir as ProjectRootDir,
        manifest: {
          name: 'package-3',
          version: '0.0.0',
        },
      },
    },
    [pkgKorDir]: {
      dependencies: [],
      package: {
        rootDir: pkgKorDir as ProjectRootDir,
        manifest: {
          name: 'package-kor',
          version: '0.0.0',
        },
      },
    },
    [pkg20Dir]: {
      dependencies: [],
      package: {
        rootDir: pkg20Dir as ProjectRootDir,
        manifest: {
          name: 'package-20',
          version: '0.0.0',
        },
      },
    },
  }

  {
    const { selectedProjectsGraph } = await filterWorkspaceProjects(projectsGraph, [{
      diff: 'HEAD~1',
    }], { workspaceDir })

    expect(Object.keys(selectedProjectsGraph)).toStrictEqual([pkg1Dir, pkg2Dir, pkgKorDir])
  }
  {
    const { selectedProjectsGraph } = await filterWorkspaceProjects(projectsGraph, [{
      diff: 'HEAD~1',
      parentDir: pkg2Dir,
    }], { workspaceDir })

    expect(Object.keys(selectedProjectsGraph)).toStrictEqual([pkg2Dir])
  }
  {
    const { selectedProjectsGraph } = await filterWorkspaceProjects(projectsGraph, [{
      diff: 'HEAD~1',
      namePattern: 'package-2*',
    }], { workspaceDir })

    expect(Object.keys(selectedProjectsGraph)).toStrictEqual([pkg2Dir])
  }
  {
    const { selectedProjectsGraph } = await filterWorkspaceProjects(projectsGraph, [{
      diff: 'HEAD~1',
      includeDependents: true,
    }], { workspaceDir, testPattern: ['*/file2.js'] })

    expect(Object.keys(selectedProjectsGraph)).toStrictEqual([pkg1Dir, pkgKorDir, pkg2Dir])
  }
})

test('select changed packages when operating under a git worktree', async () => {
  if (isCI && isWindows()) {
    return
  }

  const mainRepoDir = temporaryDirectory()
  await execa('git', ['init', '--initial-branch=main'], { cwd: mainRepoDir })
  await execa('git', ['config', 'user.email', 'x@y.z'], { cwd: mainRepoDir })
  await execa('git', ['config', 'user.name', 'xyz'], { cwd: mainRepoDir })
  await execa('git', ['commit', '--allow-empty', '--allow-empty-message', '-m', '', '--no-gpg-sign'], { cwd: mainRepoDir })

  const mainPkgADir = path.join(mainRepoDir, 'package-a')
  const mainPkgBDir = path.join(mainRepoDir, 'package-b')
  const mainPkgCDir = path.join(mainRepoDir, 'package-c')
  await mkdir(mainPkgADir)
  await mkdir(mainPkgBDir)
  await mkdir(mainPkgCDir)
  await touch(path.join(mainPkgADir, 'file.js'))
  await touch(path.join(mainPkgBDir, 'file.js'))
  await touch(path.join(mainPkgCDir, 'file.js'))
  await execa('git', ['add', '.'], { cwd: mainRepoDir })
  await execa('git', ['commit', '--allow-empty-message', '-m', '', '--no-gpg-sign'], { cwd: mainRepoDir })

  const worktreeParent = temporaryDirectory()
  const worktreeDir = path.join(worktreeParent, 'worktree')
  await execa('git', ['worktree', 'add', '-b', 'worktree-branch', worktreeDir, 'main'], { cwd: mainRepoDir })

  const worktreePkgADir = path.join(worktreeDir, 'package-a') as ProjectRootDir
  const worktreePkgBDir = path.join(worktreeDir, 'package-b') as ProjectRootDir
  const worktreePkgCDir = path.join(worktreeDir, 'package-c') as ProjectRootDir

  await touch(path.join(worktreePkgADir, 'new-file.js'))
  await execa('git', ['add', '.'], { cwd: worktreeDir })
  await execa('git', ['commit', '--allow-empty-message', '-m', '', '--no-gpg-sign'], { cwd: worktreeDir })

  const projectsGraph: ProjectGraph<BaseProject> = {
    [worktreeDir as ProjectRootDir]: {
      dependencies: [],
      package: {
        rootDir: worktreeDir as ProjectRootDir,
        manifest: { name: 'root', version: '0.0.0' },
      },
    },
    [worktreePkgADir]: {
      dependencies: [],
      package: {
        rootDir: worktreePkgADir,
        manifest: { name: 'package-a', version: '0.0.0' },
      },
    },
    [worktreePkgBDir]: {
      dependencies: [],
      package: {
        rootDir: worktreePkgBDir,
        manifest: { name: 'package-b', version: '0.0.0' },
      },
    },
    [worktreePkgCDir]: {
      dependencies: [],
      package: {
        rootDir: worktreePkgCDir,
        manifest: { name: 'package-c', version: '0.0.0' },
      },
    },
  }

  const { selectedProjectsGraph } = await filterWorkspaceProjects(projectsGraph, [{
    diff: 'HEAD~1',
  }], { workspaceDir: worktreeDir })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual([worktreePkgADir])
})

test('select changed packages when operating under a git worktree nested inside the main repository', async () => {
  if (isCI && isWindows()) {
    return
  }

  const mainRepoDir = temporaryDirectory()
  await execa('git', ['init', '--initial-branch=main'], { cwd: mainRepoDir })
  await execa('git', ['config', 'user.email', 'x@y.z'], { cwd: mainRepoDir })
  await execa('git', ['config', 'user.name', 'xyz'], { cwd: mainRepoDir })

  const mainPkgADir = path.join(mainRepoDir, 'package-a')
  const mainPkgBDir = path.join(mainRepoDir, 'package-b')
  await mkdir(mainPkgADir)
  await mkdir(mainPkgBDir)
  await touch(path.join(mainPkgADir, 'file.js'))
  await touch(path.join(mainPkgBDir, 'file.js'))
  await execa('git', ['add', '.'], { cwd: mainRepoDir })
  await execa('git', ['commit', '--allow-empty-message', '-m', '', '--no-gpg-sign'], { cwd: mainRepoDir })

  // The worktree lives inside the main repository's tree, so an
  // ancestor of the worktree has a `.git` directory while the worktree
  // itself has a `.git` file. The nearest entry must win: git anchors
  // its diff paths at the worktree root.
  const worktreeDir = path.join(mainRepoDir, 'worktrees', 'feature')
  await execa('git', ['worktree', 'add', '-b', 'feature', worktreeDir, 'main'], { cwd: mainRepoDir })

  const worktreePkgADir = path.join(worktreeDir, 'package-a') as ProjectRootDir
  const worktreePkgBDir = path.join(worktreeDir, 'package-b') as ProjectRootDir

  await touch(path.join(worktreePkgADir, 'new-file.js'))
  await execa('git', ['add', '.'], { cwd: worktreeDir })
  await execa('git', ['commit', '--allow-empty-message', '-m', '', '--no-gpg-sign'], { cwd: worktreeDir })

  const projectsGraph: ProjectGraph<BaseProject> = {
    [worktreeDir as ProjectRootDir]: {
      dependencies: [],
      package: {
        rootDir: worktreeDir as ProjectRootDir,
        manifest: { name: 'root', version: '0.0.0' },
      },
    },
    [worktreePkgADir]: {
      dependencies: [],
      package: {
        rootDir: worktreePkgADir,
        manifest: { name: 'package-a', version: '0.0.0' },
      },
    },
    [worktreePkgBDir]: {
      dependencies: [],
      package: {
        rootDir: worktreePkgBDir,
        manifest: { name: 'package-b', version: '0.0.0' },
      },
    },
  }

  const { selectedProjectsGraph } = await filterWorkspaceProjects(projectsGraph, [{
    diff: 'HEAD~1',
  }], { workspaceDir: worktreeDir })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual([worktreePkgADir])
})

test('an option-like diff ref is rejected as a bad revision instead of being parsed as a git option', async () => {
  if (isCI && isWindows()) {
    return
  }

  const workspaceDir = temporaryDirectory() as ProjectRootDir
  await execa('git', ['init', '--initial-branch=main'], { cwd: workspaceDir })
  await execa('git', ['config', 'user.email', 'x@y.z'], { cwd: workspaceDir })
  await execa('git', ['config', 'user.name', 'xyz'], { cwd: workspaceDir })
  const pkgADir = path.join(workspaceDir, 'package-a') as ProjectRootDir
  await mkdir(pkgADir)
  await touch(path.join(pkgADir, 'file.js'))
  await execa('git', ['add', '.'], { cwd: workspaceDir })
  await execa('git', ['commit', '--allow-empty-message', '-m', '', '--no-gpg-sign'], { cwd: workspaceDir })

  const projectsGraph: ProjectGraph<BaseProject> = {
    [pkgADir]: {
      dependencies: [],
      package: {
        rootDir: pkgADir,
        manifest: { name: 'package-a', version: '0.0.0' },
      },
    },
  }

  const evilOutputFile = path.join(workspaceDir, 'evil.txt')
  let err!: PnpmError
  try {
    await filterWorkspaceProjects(projectsGraph, [{ diff: `--output=${evilOutputFile}` }], { workspaceDir })
  } catch (_err: any) { // eslint-disable-line
    err = _err
  }
  expect(err).toBeDefined()
  expect(err.code).toBe('ERR_PNPM_FILTER_CHANGED')
  expect(err.message).toContain('bad revision')
  expect(fs.existsSync(evilOutputFile)).toBe(false)
})

test('selection should fail when diffing to a branch that does not exist', async () => {
  let err!: PnpmError
  try {
    await filterWorkspaceProjects(PROJECTS_GRAPH, [{ diff: 'branch-does-no-exist' }], { workspaceDir: process.cwd() })
  } catch (_err: any) { // eslint-disable-line
    err = _err
  }
  expect(err).toBeDefined()
  expect(err.code).toBe('ERR_PNPM_FILTER_CHANGED')
  expect(err.message).toBe("Filtering by changed packages failed. fatal: bad revision 'branch-does-no-exist'")
})

test('should return unmatched filters', async () => {
  const { unmatchedFilters } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: true,
      includeDependencies: true,
      namePattern: 'project-7',
    },
  ], { workspaceDir: process.cwd() })

  expect(unmatchedFilters).toStrictEqual(['project-7'])
})

test('select all packages except one', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      exclude: true,
      excludeSelf: false,
      includeDependencies: false,
      namePattern: 'project-1',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph))
    .toStrictEqual(Object.keys(omit(['/packages/project-1' as ProjectRootDir], PROJECTS_GRAPH)))
})

test('select by parentDir and exclude one package by pattern', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      parentDir: '/packages',
    },
    {
      exclude: true,
      excludeSelf: false,
      includeDependents: false,
      namePattern: '*-1',
    },
  ], { workspaceDir: process.cwd() })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/packages/project-0'])
})

test('select by parentDir with glob and exclude one package by pattern', async () => {
  const { selectedProjectsGraph } = await filterWorkspaceProjects(PROJECTS_GRAPH, [
    {
      excludeSelf: false,
      parentDir: '/packages/*',
    },
    {
      exclude: true,
      excludeSelf: false,
      includeDependents: false,
      namePattern: '*-1',
    },
  ], { workspaceDir: process.cwd(), useGlobDirFiltering: true })

  expect(Object.keys(selectedProjectsGraph)).toStrictEqual(['/packages/project-0'])
})
