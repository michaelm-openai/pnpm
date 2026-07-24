import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, test } from '@jest/globals'
import { depPathToFilename, refToRelative } from '@pnpm/deps.path'
import type { PackageSnapshots, ProjectSnapshot } from '@pnpm/lockfile.fs'
import type { DepPath, ProjectId } from '@pnpm/types'

import { buildDependentsTree } from '../lib/buildDependentsTree.js'

function refToRelativeOrThrow (reference: string, pkgName: string): DepPath {
  const relative = refToRelative(reference, pkgName)
  if (relative == null) {
    throw new Error(`Unable to create key for ${pkgName} with reference ${reference}`)
  }
  return relative
}

/**
 * Creates a temporary directory with a minimal virtual store structure so that
 * `buildDependentsTree` can resolve package paths and read manifests.
 *
 * Returns the lockfileDir path and a cleanup function.
 */
function createMockProject (packages: Record<string, { version: string, manifest: Record<string, unknown>, deps?: string[] }>): {
  lockfileDir: string
  currentPackages: PackageSnapshots
  importers: Record<ProjectId, ProjectSnapshot>
  cleanup: () => void
} {
  const lockfileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-test-'))
  const virtualStoreDir = path.join(lockfileDir, 'node_modules', '.pnpm')
  const currentPackages: PackageSnapshots = {}

  for (const [pkgName, info] of Object.entries(packages)) {
    const depPath = refToRelativeOrThrow(info.version, pkgName)
    const depFilename = depPathToFilename(depPath, 120)
    const pkgDir = path.join(virtualStoreDir, depFilename, 'node_modules', pkgName)
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: pkgName,
      version: info.version,
      ...info.manifest,
    }))

    const deps: Record<string, string> = {}
    for (const dep of info.deps ?? []) {
      const depPkg = packages[dep]
      if (depPkg) {
        deps[dep] = refToRelativeOrThrow(depPkg.version, dep)
      }
    }

    currentPackages[depPath] = {
      resolution: { integrity: `${pkgName}-mock-integrity` },
      dependencies: deps,
    }
  }

  // Add leaf packages that are referenced as dependencies but not in the packages map
  for (const [, info] of Object.entries(packages)) {
    for (const dep of info.deps ?? []) {
      const depPath = refToRelativeOrThrow(packages[dep]?.version ?? '1.0.0', dep)
      if (currentPackages[depPath] == null) {
        currentPackages[depPath] = {
          resolution: { integrity: `${dep}-mock-integrity` },
          dependencies: {},
        }
      }
    }
  }

  // Single root importer that depends on all top-level packages
  const rootDeps: Record<string, string> = {}
  for (const [pkgName, info] of Object.entries(packages)) {
    rootDeps[pkgName] = info.version
  }

  const importers = {
    '.': {
      dependencies: rootDeps,
      specifiers: {},
    },
  } as Record<ProjectId, ProjectSnapshot>

  return {
    lockfileDir,
    currentPackages,
    importers,
    cleanup: () => {
      fs.rmSync(lockfileDir, { recursive: true, force: true })
    },
  }
}

function createMockLinkedWorkspace (projects: Record<string, {
  name: string
  version: string
  dependencies?: Record<string, string>
}>): {
  lockfileDir: string
  importers: Record<ProjectId, ProjectSnapshot>
  importerInfoMap: Map<string, { name: string, version: string, manifest: { name: string, version: string } }>
  cleanup: () => void
} {
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pnpm-linked-importer-test-'))
  const lockfileDir = path.join(fixtureDir, 'workspace')
  fs.mkdirSync(lockfileDir, { recursive: true })

  const importers = {} as Record<ProjectId, ProjectSnapshot>
  const importerInfoMap = new Map<string, {
    name: string
    version: string
    manifest: { name: string, version: string }
  }>()

  for (const [importerId, project] of Object.entries(projects)) {
    const projectDir = path.resolve(lockfileDir, importerId)
    fs.mkdirSync(projectDir, { recursive: true })
    fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({
      name: project.name,
      version: project.version,
      dependencies: project.dependencies,
    }))

    importers[importerId as ProjectId] = {
      dependencies: project.dependencies,
      specifiers: project.dependencies ?? {},
    } as ProjectSnapshot
    importerInfoMap.set(importerId, {
      name: project.name,
      version: project.version,
      manifest: { name: project.name, version: project.version },
    })
  }

  return {
    lockfileDir,
    importers,
    importerInfoMap,
    cleanup: () => fs.rmSync(fixtureDir, { recursive: true, force: true }),
  }
}

describe('buildDependentsTree', () => {
  test('lockfile-only queries use the configured virtual-store directory and path length', async () => {
    const packageName = '@example/package-with-an-intentionally-long-virtual-store-identity'
    const { lockfileDir, currentPackages, importers, cleanup } = createMockProject({
      [packageName]: { version: '1.0.0', manifest: {} },
    })

    try {
      const depPath = refToRelativeOrThrow('1.0.0', packageName)
      const defaultVirtualStoreDir = path.join(lockfileDir, 'node_modules', '.pnpm')
      const virtualStoreDir = path.join(lockfileDir, 'custom_virtual_store')
      const configuredMaxLength = 32
      const configuredPackageDir = path.join(
        virtualStoreDir,
        depPathToFilename(depPath, configuredMaxLength)
      )
      fs.mkdirSync(virtualStoreDir, { recursive: true })
      fs.renameSync(
        path.join(defaultVirtualStoreDir, depPathToFilename(depPath, 120)),
        configuredPackageDir
      )

      const trees = await buildDependentsTree([packageName], [lockfileDir], {
        checkWantedLockfileOnly: true,
        importerInfoMap: new Map([
          ['.', { name: 'consumer', version: '1.0.0' }],
        ]),
        lockfile: {
          lockfileVersion: '9.0',
          importers,
          packages: currentPackages,
        },
        lockfileDir,
        virtualStoreDir,
        virtualStoreDirMaxLength: configuredMaxLength,
      })

      expect(trees).toEqual([
        expect.objectContaining({
          name: packageName,
          path: path.join(configuredPackageDir, 'node_modules', packageName),
        }),
      ])
    } finally {
      cleanup()
    }
  })

  describe('linked workspace importers', () => {
    test('does not change ordinary why results without the all-workspaces option', async () => {
      const { lockfileDir, importers, importerInfoMap, cleanup } = createMockLinkedWorkspace({
        '.': {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { '@example/analytics': 'link:packages/analytics' },
        },
        'packages/analytics': { name: '@example/analytics', version: '2.0.0' },
      })

      try {
        const trees = await buildDependentsTree(['@example/analytics'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          lockfile: { lockfileVersion: '9.0', importers, packages: {} },
        })

        expect(trees).toEqual([])
      } finally {
        cleanup()
      }
    })

    test('finds linked workspace importers at their real source-project paths', async () => {
      const { lockfileDir, importers, importerInfoMap, cleanup } = createMockLinkedWorkspace({
        '.': {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { '@example/analytics': 'link:packages/analytics' },
        },
        'packages/analytics': { name: '@example/analytics', version: '2.0.0' },
      })

      try {
        const trees = await buildDependentsTree(['@example/analytics'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          includeLinkedWorkspaceImporters: true,
          lockfile: { lockfileVersion: '9.0', importers, packages: {} },
        })

        expect(trees).toEqual([{
          name: '@example/analytics',
          displayName: undefined,
          version: '2.0.0',
          path: path.join(lockfileDir, 'packages/analytics'),
          dependents: [{ name: 'consumer', version: '1.0.0', depField: 'dependencies' }],
        }])
      } finally {
        cleanup()
      }
    })

    test('matches linked workspace packages by their dependency alias', async () => {
      const { lockfileDir, importers, importerInfoMap, cleanup } = createMockLinkedWorkspace({
        '.': {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { 'analytics-alias': 'link:packages/analytics' },
        },
        'packages/analytics': { name: '@example/analytics', version: '2.0.0' },
      })

      try {
        const trees = await buildDependentsTree(['analytics-alias'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          includeLinkedWorkspaceImporters: true,
          lockfile: { lockfileVersion: '9.0', importers, packages: {} },
        })

        expect(trees).toHaveLength(1)
        expect(trees[0]).toMatchObject({
          name: '@example/analytics',
          path: path.join(lockfileDir, 'packages/analytics'),
          dependents: [{ name: 'consumer', depField: 'dependencies' }],
        })
      } finally {
        cleanup()
      }
    })

    test('follows an external linked importer only when the lockfile declares it', async () => {
      const { lockfileDir, importers, importerInfoMap, cleanup } = createMockLinkedWorkspace({
        '.': {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { '@example/analytics': 'link:../analytics' },
        },
        '../analytics': { name: '@example/analytics', version: '2.0.0' },
      })

      try {
        const trees = await buildDependentsTree(['@example/analytics'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          includeLinkedWorkspaceImporters: true,
          lockfile: { lockfileVersion: '9.0', importers, packages: {} },
        })

        expect(trees).toHaveLength(1)
        expect(trees[0]).toMatchObject({
          name: '@example/analytics',
          path: path.resolve(lockfileDir, '../analytics'),
          dependents: [{ name: 'consumer', depField: 'dependencies' }],
        })

        const undeclaredImporters = Object.fromEntries(
          Object.entries(importers).filter(([importerId]) => importerId !== '../analytics')
        ) as Record<ProjectId, ProjectSnapshot>
        const undeclaredTrees = await buildDependentsTree(['@example/analytics'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          includeLinkedWorkspaceImporters: true,
          lockfile: {
            lockfileVersion: '9.0',
            importers: undeclaredImporters,
            packages: {},
          },
        })

        expect(undeclaredTrees).toEqual([])
      } finally {
        cleanup()
      }
    })

    test('retains transitive reverse paths through linked workspace importers', async () => {
      const { lockfileDir, importers, importerInfoMap, cleanup } = createMockLinkedWorkspace({
        '.': {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { middle: 'link:packages/middle' },
        },
        'packages/middle': {
          name: 'middle',
          version: '2.0.0',
          dependencies: { '@example/analytics': 'link:../analytics' },
        },
        'packages/analytics': { name: '@example/analytics', version: '3.0.0' },
      })

      try {
        const trees = await buildDependentsTree(['@example/analytics'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          includeLinkedWorkspaceImporters: true,
          lockfile: { lockfileVersion: '9.0', importers, packages: {} },
        })

        expect(trees).toHaveLength(1)
        expect(trees[0]).toMatchObject({
          name: '@example/analytics',
          dependents: [{
            name: 'middle',
            version: '2.0.0',
            depField: 'dependencies',
            dependents: [{ name: 'consumer', version: '1.0.0', depField: 'dependencies' }],
          }],
        })
      } finally {
        cleanup()
      }
    })

    test('marks cycles through linked workspace importers', async () => {
      const { lockfileDir, importers, importerInfoMap, cleanup } = createMockLinkedWorkspace({
        '.': {
          name: 'consumer',
          version: '1.0.0',
          dependencies: { '@example/analytics': 'link:packages/analytics' },
        },
        'packages/analytics': {
          name: '@example/analytics',
          version: '2.0.0',
          dependencies: { consumer: 'link:../..' },
        },
      })

      try {
        const trees = await buildDependentsTree(['@example/analytics'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          includeLinkedWorkspaceImporters: true,
          lockfile: { lockfileVersion: '9.0', importers, packages: {} },
        })

        expect(trees).toHaveLength(1)
        expect(trees[0].dependents).toMatchObject([{
          name: 'consumer',
          depField: 'dependencies',
          dependents: [{ name: '@example/analytics', version: '2.0.0', circular: true }],
        }])
      } finally {
        cleanup()
      }
    })
  })

  test('does not deduplicate workspace importer leaves', async () => {
    const { lockfileDir, currentPackages, importers, cleanup } = createMockProject({
      target: { version: '1.0.0', manifest: {} },
      bridge: { version: '1.0.0', manifest: {}, deps: ['target'] },
    })

    try {
      const trees = await buildDependentsTree(['target'], [lockfileDir], {
        lockfileDir,
        importerInfoMap: new Map([
          ['.', { name: 'consumer', version: '1.0.0' }],
        ]),
        includeLinkedWorkspaceImporters: true,
        lockfile: {
          lockfileVersion: '9.0',
          importers,
          packages: currentPackages,
        },
      })

      expect(trees).toHaveLength(1)
      expect(trees[0].dependents).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'consumer' }),
        expect.objectContaining({
          name: 'bridge',
          dependents: [expect.objectContaining({ name: 'consumer' })],
        }),
      ]))
      expect(trees[0].dependents.find(({ name }) => name === 'consumer')).not.toHaveProperty('deduped')
      const bridge = trees[0].dependents.find(({ name }) => name === 'bridge')
      expect(bridge?.dependents?.[0]).not.toHaveProperty('deduped')
    } finally {
      cleanup()
    }
  })

  test('uses the owner-specific virtual store, virtual-store limit, and modules directory', async () => {
    const packageName = '@example/package-with-an-intentionally-long-virtual-store-identity'
    const { lockfileDir, currentPackages, importers, cleanup } = createMockProject({
      [packageName]: {
        version: '1.0.0',
        manifest: {},
      },
    })

    try {
      const depPath = refToRelativeOrThrow('1.0.0', packageName)
      const modulesDir = path.join(lockfileDir, 'custom_modules')
      const virtualStoreDir = path.join(lockfileDir, 'custom_virtual_store')
      const virtualStoreDirMaxLength = 32
      const originalPackageDir = path.join(
        lockfileDir,
        'node_modules/.pnpm',
        depPathToFilename(depPath, 120)
      )
      const customPackageDir = path.join(
        virtualStoreDir,
        depPathToFilename(depPath, virtualStoreDirMaxLength)
      )
      fs.mkdirSync(path.dirname(customPackageDir), { recursive: true })
      fs.renameSync(originalPackageDir, customPackageDir)

      const trees = await buildDependentsTree([packageName], [lockfileDir], {
        lockfileDir,
        modulesDir,
        virtualStoreDir,
        virtualStoreDirMaxLength,
        importerInfoMap: new Map([
          ['.', { name: 'consumer', version: '1.0.0' }],
        ]),
        lockfile: {
          lockfileVersion: '9.0',
          importers,
          packages: currentPackages,
        },
      })

      expect(trees).toHaveLength(1)
      expect(trees[0]).toMatchObject({
        name: packageName,
        path: path.join(customPackageDir, 'node_modules', packageName),
      })
    } finally {
      cleanup()
    }
  })

  describe('nameFormatter', () => {
    test('populates displayName on matched root and intermediate nodes', async () => {
      const { lockfileDir, currentPackages, importers, cleanup } = createMockProject({
        target: {
          version: '1.0.0',
          manifest: { componentName: 'ui/target' },
        },
        mid: {
          version: '2.0.0',
          manifest: { componentName: 'utils/mid' },
          deps: ['target'],
        },
      })

      try {
        // mid depends on target; root importer depends on both
        const importerInfoMap = new Map([
          ['.', { name: 'my-project', version: '0.0.0' }],
        ])

        const trees = await buildDependentsTree(['target'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          lockfile: {
            lockfileVersion: '9.0',
            importers,
            packages: currentPackages,
          },
          nameFormatter: ({ manifest }) => {
            const m = manifest as unknown as Record<string, unknown>
            return typeof m.componentName === 'string' ? m.componentName : undefined
          },
        })

        expect(trees).toHaveLength(1)
        // Root tree node should have displayName from the formatter
        expect(trees[0].name).toBe('target')
        expect(trees[0].displayName).toBe('ui/target')

        // The dependents should include mid (which itself depends on target)
        // and the root importer
        const midNode = trees[0].dependents.find(d => d.name === 'mid')
        expect(midNode).toBeDefined()
        expect(midNode!.displayName).toBe('utils/mid')

        // Importer node should not have displayName (nameFormatter is only for packages)
        const importerNode = trees[0].dependents.find(d => d.name === 'my-project')
        if (importerNode) {
          expect(importerNode.displayName).toBeUndefined()
        }
      } finally {
        cleanup()
      }
    })

    test('displayName is undefined when nameFormatter is not provided', async () => {
      const { lockfileDir, currentPackages, importers, cleanup } = createMockProject({
        target: {
          version: '1.0.0',
          manifest: { componentName: 'ui/target' },
        },
      })

      try {
        const importerInfoMap = new Map([
          ['.', { name: 'my-project', version: '0.0.0' }],
        ])

        const trees = await buildDependentsTree(['target'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          lockfile: {
            lockfileVersion: '9.0',
            importers,
            packages: currentPackages,
          },
        })

        expect(trees).toHaveLength(1)
        expect(trees[0].displayName).toBeUndefined()
      } finally {
        cleanup()
      }
    })

    test('displayName is undefined when nameFormatter returns undefined', async () => {
      const { lockfileDir, currentPackages, importers, cleanup } = createMockProject({
        target: {
          version: '1.0.0',
          manifest: {},
        },
      })

      try {
        const importerInfoMap = new Map([
          ['.', { name: 'my-project', version: '0.0.0' }],
        ])

        const trees = await buildDependentsTree(['target'], [lockfileDir], {
          lockfileDir,
          importerInfoMap,
          lockfile: {
            lockfileVersion: '9.0',
            importers,
            packages: currentPackages,
          },
          nameFormatter: ({ manifest }) => {
            const m = manifest as unknown as Record<string, unknown>
            return typeof m.componentName === 'string' ? m.componentName : undefined
          },
        })

        expect(trees).toHaveLength(1)
        expect(trees[0].displayName).toBeUndefined()
      } finally {
        cleanup()
      }
    })
  })
})
