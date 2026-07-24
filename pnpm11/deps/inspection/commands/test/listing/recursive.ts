import path from 'node:path'
import { stripVTControlCharacters as stripAnsi } from 'node:util'

import { expect, test } from '@jest/globals'
import { list, why } from '@pnpm/deps.inspection.commands'
import { PnpmError } from '@pnpm/error'
import { install } from '@pnpm/installing.commands'
import { prepare, preparePackages } from '@pnpm/prepare'
import { addDistTag } from '@pnpm/testing.registry-mock'
import { filterProjectsBySelectorObjectsFromDir } from '@pnpm/workspace.projects-filter'
import { writeYamlFileSync } from 'write-yaml-file'

import { determineReportAs, groupWorkspaceProjectDirs, mergeWorkspaceOutputs, renderWorkspaceInspection } from '../../src/listing/common.js'
import { DEFAULT_OPTS } from './utils/index.js'

test('parseable output takes precedence over JSON output', () => {
  expect(determineReportAs({ json: true, parseable: true })).toBe('parseable')
})

test('merges parseable workspace output without parsing it as JSON', () => {
  expect(mergeWorkspaceOutputs([
    { output: '/workspace/first', workspaceDir: '/workspace' },
    { output: '/workspace/nested/second', workspaceDir: '/workspace/nested' },
  ], determineReportAs({ json: true, parseable: true }))).toBe(
    '/workspace/first\n/workspace/nested/second'
  )
})

test('tags JSON results with their owning workspace', () => {
  expect(JSON.parse(mergeWorkspaceOutputs([
    { output: JSON.stringify([{ name: 'first' }]), workspaceDir: '/workspace' },
    { output: JSON.stringify([{ name: 'second' }]), workspaceDir: '/workspace/nested' },
  ], 'json'))).toStrictEqual([
    { name: 'first', workspace: '/workspace' },
    { name: 'second', workspace: '/workspace/nested' },
  ])
})

test('groups shared and per-project lockfiles by their workspace owner', () => {
  expect(Array.from(groupWorkspaceProjectDirs([
    { workspaceDir: '/workspace', projectDirs: ['/workspace/app', '/workspace/shared'] },
    { workspaceDir: '/workspace/nested', projectDirs: ['/workspace/nested/first'] },
    { workspaceDir: '/workspace/nested', projectDirs: ['/workspace/nested/second'] },
  ]))).toStrictEqual([
    ['/workspace', ['/workspace/app', '/workspace/shared']],
    ['/workspace/nested', ['/workspace/nested/first', '/workspace/nested/second']],
  ])
})

test('skips a nested workspace with an incompatible lockfile version', async () => {
  await expect(renderWorkspaceInspection(
    '/workspace/nested',
    '/workspace',
    async () => {
      throw new PnpmError('LOCKFILE_BREAKING_CHANGE', 'incompatible lockfile')
    }
  )).resolves.toBe('')
})

test('propagates an incompatible root workspace lockfile', async () => {
  await expect(renderWorkspaceInspection(
    '/workspace',
    '/workspace',
    async () => {
      throw new PnpmError('LOCKFILE_BREAKING_CHANGE', 'incompatible lockfile')
    }
  )).rejects.toMatchObject({ code: 'ERR_PNPM_LOCKFILE_BREAKING_CHANGE' })
})

test('does not suppress a malformed nested workspace lockfile', async () => {
  await expect(renderWorkspaceInspection(
    '/workspace/nested',
    '/workspace',
    async () => {
      throw new PnpmError('BROKEN_LOCKFILE', 'malformed lockfile')
    }
  )).rejects.toMatchObject({ code: 'ERR_PNPM_BROKEN_LOCKFILE' })
})

test('recursive list', async () => {
  preparePackages([
    {
      name: 'project-1',
      version: '1.0.0',

      dependencies: {
        'is-positive': '1.0.0',
      },
    },
    {
      name: 'project-2',
      version: '1.0.0',

      dependencies: {
        'is-negative': '1.0.0',
      },
    },
    {
      name: 'project-3',
      version: '1.0.0',
    },
  ])

  const { allProjects, selectedProjectsGraph } = await filterProjectsBySelectorObjectsFromDir(process.cwd(), [])
  await install.handler({
    ...DEFAULT_OPTS,
    allProjects,
    cacheDir: path.resolve('cache'),
    dir: process.cwd(),
    recursive: true,
    selectedProjectsGraph,
    workspaceDir: process.cwd(),
  })

  const output = await list.handler({
    ...DEFAULT_OPTS,
    allProjects,
    dir: process.cwd(),
    recursive: true,
    selectedProjectsGraph,
  }, [])

  expect(stripAnsi(output as unknown as string)).toBe(`Legend: production dependency, optional only, dev only

project-1@1.0.0 ${path.resolve('project-1')}
│
│   dependencies:
└── is-positive@1.0.0

1 package

Legend: production dependency, optional only, dev only

project-2@1.0.0 ${path.resolve('project-2')}
│
│   dependencies:
└── is-negative@1.0.0

1 package`)
})

test('all-workspaces recursive list propagates a nested finder error', async () => {
  preparePackages([
    { name: 'nested-app', version: '1.0.0' },
  ])

  const projects = await filterProjectsBySelectorObjectsFromDir(process.cwd(), [])
  const nestedApp = projects.allProjects.find(({ manifest }) => manifest.name === 'nested-app')
  if (nestedApp == null) throw new Error('Expected nested-app in the workspace projects')

  await expect(list.handler({
    ...DEFAULT_OPTS,
    ...projects,
    allWorkspaces: true,
    dir: process.cwd(),
    findBy: ['missing-finder'],
    recursive: true,
    workspaceProjectContexts: [{
      workspaceDir: path.join(process.cwd(), 'nested-workspace'),
      lockfileDir: process.cwd(),
      projectDirs: [nestedApp.rootDir],
    }],
  }, [])).rejects.toMatchObject({ code: 'ERR_PNPM_FINDER_NOT_FOUND' })
})

test('all-workspaces recursive list uses the finder and virtual-store settings of each workspace', async () => {
  preparePackages([
    { name: 'nested-app', version: '1.0.0' },
  ])

  const projects = await filterProjectsBySelectorObjectsFromDir(process.cwd(), [])
  const nestedApp = projects.allProjects.find(({ manifest }) => manifest.name === 'nested-app')
  if (nestedApp == null) throw new Error('Expected nested-app in the workspace projects')

  const output = await list.handler({
    ...DEFAULT_OPTS,
    ...projects,
    allWorkspaces: true,
    dir: process.cwd(),
    findBy: ['workspace-finder'],
    finders: {
      'workspace-finder': () => {
        throw new Error('The root finder must not be used for a nested workspace')
      },
    },
    json: true,
    recursive: true,
    workspaceProjectContexts: [{
      workspaceDir: path.join(process.cwd(), 'nested-workspace'),
      lockfileDir: process.cwd(),
      projectDirs: [nestedApp.rootDir],
      virtualStoreDirMaxLength: 83,
      finders: { 'workspace-finder': () => true },
    }],
  }, [])

  expect(JSON.parse(output)).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'nested-app' }),
  ]))
})

test('recursive list with sharedWorkspaceLockfile', async () => {
  await addDistTag({ package: '@pnpm.e2e/dep-of-pkg-with-1-dep', version: '100.1.0', distTag: 'latest' })
  preparePackages([
    {
      name: 'project-1',
      version: '1.0.0',

      dependencies: {
        '@pnpm.e2e/pkg-with-1-dep': '100.0.0',
      },
    },
    {
      name: 'project-2',
      version: '1.0.0',

      dependencies: {
        'is-negative': '1.0.0',
      },
    },
    {
      name: 'project-3',
      version: '1.0.0',
    },
  ])

  writeYamlFileSync('pnpm-workspace.yaml', {
    packages: ['**', '!store/**'],
    sharedWorkspaceLockfile: true,
  })

  const { allProjects, selectedProjectsGraph } = await filterProjectsBySelectorObjectsFromDir(process.cwd(), [])
  await install.handler({
    ...DEFAULT_OPTS,
    allProjects,
    cacheDir: path.resolve('cache'),
    dir: process.cwd(),
    recursive: true,
    selectedProjectsGraph,
    workspaceDir: process.cwd(),
  })

  const output = await list.handler({
    ...DEFAULT_OPTS,
    allProjects,
    cliOptions: { depth: 2 },
    dir: process.cwd(),
    recursive: true,
    selectedProjectsGraph,
  }, [])

  expect(stripAnsi(output as unknown as string)).toBe(`Legend: production dependency, optional only, dev only

project-1@1.0.0 ${path.resolve('project-1')}
│
│   dependencies:
└─┬ @pnpm.e2e/pkg-with-1-dep@100.0.0
  └── @pnpm.e2e/dep-of-pkg-with-1-dep@100.1.0

2 packages

Legend: production dependency, optional only, dev only

project-2@1.0.0 ${path.resolve('project-2')}
│
│   dependencies:
└── is-negative@1.0.0

1 package`)
})

test('recursive list --filter', async () => {
  preparePackages([
    {
      name: 'project-1',
      version: '1.0.0',

      dependencies: {
        'is-positive': '1.0.0',
        'project-2': '1.0.0',
      },
    },
    {
      name: 'project-2',
      version: '1.0.0',

      dependencies: {
        'is-negative': '1.0.0',
      },
    },
    {
      name: 'project-3',
      version: '1.0.0',

      dependencies: {
        'is-negative': '1.0.0',
        'is-positive': '1.0.0',
      },
    },
  ])

  await install.handler({
    ...DEFAULT_OPTS,
    ...await filterProjectsBySelectorObjectsFromDir(process.cwd(), []),
    cacheDir: path.resolve('cache'),
    dir: process.cwd(),
    recursive: true,
    workspaceDir: process.cwd(),
  })

  const output = await list.handler({
    ...DEFAULT_OPTS,
    dir: process.cwd(),
    recursive: true,
    ...await filterProjectsBySelectorObjectsFromDir(process.cwd(), [
      { includeDependencies: true, namePattern: 'project-1' },
    ]),
  }, [])

  expect(stripAnsi(output as unknown as string)).toBe(`Legend: production dependency, optional only, dev only

project-1@1.0.0 ${path.resolve('project-1')}
│
│   dependencies:
├── is-positive@1.0.0
└── project-2@link:../project-2

2 packages

Legend: production dependency, optional only, dev only

project-2@1.0.0 ${path.resolve('project-2')}
│
│   dependencies:
└── is-negative@1.0.0

1 package`)
})

test('recursive list --filter link-workspace-packages=false', async () => {
  preparePackages([
    {
      dependencies: {
        'is-positive': '1.0.0',
        'project-2': 'workspace:*',
      },
      name: 'project-1',
      version: '1.0.0',
    },
    {
      name: 'project-2',
      version: '1.0.0',
    },
    {
      name: 'is-positive',
      version: '1.0.0',
    },
  ])

  await install.handler({
    ...DEFAULT_OPTS,
    ...await filterProjectsBySelectorObjectsFromDir(process.cwd(), [], { linkWorkspacePackages: false }),
    cacheDir: path.resolve('cache'),
    dir: process.cwd(),
    linkWorkspacePackages: false,
    recursive: true,
    workspaceDir: process.cwd(),
  })

  const output = await list.handler({
    ...DEFAULT_OPTS,
    dir: process.cwd(),
    recursive: true,
    ...await filterProjectsBySelectorObjectsFromDir(process.cwd(), [
      { includeDependencies: true, namePattern: 'project-1' },
    ], { linkWorkspacePackages: false }),
  }, [])

  expect(stripAnsi(output as unknown as string)).toBe(`Legend: production dependency, optional only, dev only

project-1@1.0.0 ${path.resolve('project-1')}
│
│   dependencies:
├── is-positive@1.0.0
└── project-2@link:../project-2

2 packages`)
})

test('`pnpm recursive why` should fail if no package name was provided', async () => {
  prepare()

  let err!: PnpmError
  try {
    await why.handler({
      ...DEFAULT_OPTS,
      ...await filterProjectsBySelectorObjectsFromDir(process.cwd(), []),
      dir: process.cwd(),
      recursive: true,
    }, [])
  } catch (_err: any) { // eslint-disable-line
    err = _err
  }

  expect(err.code).toBe('ERR_PNPM_MISSING_PACKAGE_NAME')
  expect(err.message).toMatch('`pnpm why` requires the package name')
})
