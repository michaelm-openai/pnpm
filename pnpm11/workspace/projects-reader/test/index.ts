import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, expect, jest, test } from '@jest/globals'
import { logger } from '@pnpm/logger'
import {
  findWorkspaceProjects,
  findWorkspaceProjectsNoCheck,
} from '@pnpm/workspace.projects-reader'
import { readWorkspaceManifest } from '@pnpm/workspace.workspace-manifest-reader'

beforeEach(() => {
  jest.spyOn(logger, 'warn')
})

afterEach(() => {
  jest.mocked(logger.warn).mockRestore()
})

test('findWorkspaceProjectsNoCheck() skips engine checks', async () => {
  const fixturePath = path.join(import.meta.dirname, '__fixtures__/bad-engine')

  const workspaceManifest = await readWorkspaceManifest(fixturePath)
  if (workspaceManifest?.packages == null) {
    throw new Error(`Unexpected test setup failure. No pnpm-workspace.yaml packages were defined at ${fixturePath}`)
  }

  const pkgs = await findWorkspaceProjectsNoCheck(fixturePath, {
    patterns: workspaceManifest.packages,
  })
  expect(pkgs).toHaveLength(1)
  expect(pkgs[0].manifest.name).toBe('pkg')
})

test.each([
  {
    description: 'a literal external package',
    patterns: ['../../components/component-1'],
    expected: ['component-1', 'foo'],
  },
  {
    description: 'an external glob',
    patterns: ['../../components/*'],
    expected: ['component-1', 'component-2', 'foo'],
  },
  {
    description: 'a normalized external glob',
    patterns: ['./../..//components/../components/./*'],
    expected: ['component-1', 'component-2', 'foo'],
  },
  {
    description: 'an excluded external package',
    patterns: ['../../components/*', '!../../components/component-2', '!components/component-1'],
    expected: ['component-1', 'foo'],
  },
  {
    description: 'overlapping external patterns',
    patterns: ['../../components/*', '../../components/component-1'],
    expected: ['component-1', 'component-2', 'foo'],
  },
])('findWorkspaceProjectsNoCheck() finds $description', async ({ patterns, expected }) => {
  const workspaceRoot = path.join(import.meta.dirname, 'findPackages-fixtures/many-pkgs/libs/foo')
  const projects = await findWorkspaceProjectsNoCheck(workspaceRoot, { patterns })

  expect(projects.map(({ manifest }) => manifest.name).sort()).toStrictEqual(expected)
})

test('findWorkspaceProjectsNoCheck() ignores external dependency directories', async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'pnpm-external-workspace-'))

  try {
    const fixtureProjects: Array<[string, string]> = [
      ['apps/web', 'web'],
      ['apps/web/local', 'local'],
      ['lib/analytics', 'analytics'],
      ['lib/node_modules/ignored', 'ignored'],
      ['lib/bower_components/ignored', 'also-ignored'],
    ]
    await Promise.all(fixtureProjects.map(async ([relativePath, name]) => {
      const projectRoot = path.join(fixtureRoot, relativePath)
      await fs.mkdir(projectRoot, { recursive: true })
      await fs.writeFile(path.join(projectRoot, 'package.json'), JSON.stringify({ name, version: '1.0.0' }))
    }))

    const patterns: Array<[string, string[]]> = [
      ['../../lib/**', ['web', 'analytics']],
      ['..//../lib/**', ['web', 'analytics']],
      ['placeholder/../../../lib/**', ['web', 'analytics']],
      ['../../**', ['web', 'analytics']],
      ['../*/**', ['web']],
    ]
    await Promise.all(patterns.map(async ([pattern, expected]) => {
      const projects = await findWorkspaceProjectsNoCheck(path.join(fixtureRoot, 'apps/web'), {
        patterns: [pattern],
      })

      expect(projects.map(({ manifest }) => manifest.name)).toStrictEqual(expected)
    }))
  } finally {
    await fs.rm(fixtureRoot, { recursive: true, force: true })
  }
})

test('findWorkspaceProjectsNoCheck() finds external packages without a root manifest', async () => {
  const fixtureRoot = path.join(import.meta.dirname, 'findPackages-fixtures/many-pkgs')
  const workspaceRoot = path.join(fixtureRoot, 'components')
  const projects = await findWorkspaceProjectsNoCheck(workspaceRoot, {
    patterns: ['../libs/*'],
  })

  expect(projects.map(({ manifest }) => manifest.name)).toStrictEqual(['foo'])
  expect(projects[0].rootDir).toBe(path.join(fixtureRoot, 'libs/foo'))
})

test('findWorkspaceProjects() outputs warnings for non-root workspace project', async () => {
  const fixturePath = path.join(import.meta.dirname, '__fixtures__/warning-for-non-root-project')

  const workspaceManifest = await readWorkspaceManifest(fixturePath)
  if (workspaceManifest?.packages == null) {
    throw new Error(`Unexpected test setup failure. No pnpm-workspace.yaml packages were defined at ${fixturePath}`)
  }

  const pkgs = await findWorkspaceProjects(fixturePath, {
    patterns: workspaceManifest.packages,
    sharedWorkspaceLockfile: true,
  })
  expect(pkgs).toHaveLength(3)
  const barPath = path.join(fixturePath, 'packages/bar')
  expect(
    jest.mocked(logger.warn).mock.calls
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  ).toStrictEqual([
    [{ prefix: barPath, message: `The field "resolutions" was found in ${barPath}/package.json. This will not take effect. Configure dependency overrides in pnpm-workspace.yaml using the "overrides" field instead.` }],
  ])
})
