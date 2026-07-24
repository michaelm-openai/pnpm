import assert from 'node:assert'
import util from 'node:util'

import type { Config, ConfigContext } from '@pnpm/config.reader'
import { logger } from '@pnpm/logger'
import type { Finder, IncludedDependencies, Project } from '@pnpm/types'

import { determineReportAs, groupWorkspaceProjectDirs, mergeWorkspaceOutputs, renderWorkspaceInspection } from './common.js'
import { render } from './list.js'

export async function listRecursive (
  pkgs: Project[],
  params: string[],
  opts: Pick<Config, 'lockfileDir' | 'virtualStoreDir' | 'virtualStoreDirMaxLength'> & {
    allWorkspaces?: boolean
    depth?: number
    include: IncludedDependencies
    json?: boolean
    long?: boolean
    parseable?: boolean
    lockfileDir?: string
    dir?: string
    modulesDir?: string
    finders?: Record<string, Finder>
    findBy?: string[]
    checkWantedLockfileOnly?: boolean
    onlyProjects?: boolean
    workspaceDir?: string
    allProjects?: Project[]
    workspaceProjectContexts?: ConfigContext['workspaceProjectContexts']
  }
): Promise<string> {
  const depth = opts.depth ?? 0
  if (opts.allWorkspaces && opts.workspaceProjectContexts) {
    const selectedProjectDirs = new Set(pkgs.map(({ rootDir }) => rootDir))
    const projectDirsByWorkspace = groupWorkspaceProjectDirs(opts.workspaceProjectContexts)
    const outputs = await Promise.all(opts.workspaceProjectContexts.map(async (context) => {
      const projectDirs = (context.selectedProjectDirs ?? context.projectDirs)
        .filter((projectDir) => selectedProjectDirs.has(projectDir))
      if (projectDirs.length === 0) return { output: '', workspaceDir: context.workspaceDir }

      return {
        output: await renderWorkspaceInspection(
          context.workspaceDir,
          opts.workspaceDir ?? opts.dir ?? process.cwd(),
          () => render(projectDirs, params, {
            ...opts,
            alwaysPrintRootPackage: depth === -1,
            lockfileDir: context.lockfileDir,
            allowedWorkspaceProjectDirs: projectDirsByWorkspace.get(context.workspaceDir),
            modulesDir: context.modulesDir,
            virtualStoreDir: context.virtualStoreDir,
            virtualStoreDirMaxLength: context.virtualStoreDirMaxLength ?? opts.virtualStoreDirMaxLength,
            finders: context.finders,
          })
        ),
        workspaceDir: context.workspaceDir,
      }
    }))

    return mergeWorkspaceOutputs(outputs, determineReportAs(opts))
  }

  if (opts.lockfileDir) {
    return render(pkgs.map((pkg) => pkg.rootDir), params, {
      ...opts,
      alwaysPrintRootPackage: depth === -1,
      lockfileDir: opts.lockfileDir,
    })
  }
  const outputs = (await Promise.all(pkgs.map(async ({ rootDir }) => {
    try {
      return await render([rootDir], params, {
        ...opts,
        alwaysPrintRootPackage: depth === -1,
        lockfileDir: opts.lockfileDir ?? rootDir,
      })
    } catch (err: unknown) {
      assert(util.types.isNativeError(err))
      const errWithPrefix = Object.assign(err, {
        prefix: rootDir,
      })
      logger.info(errWithPrefix)
      throw errWithPrefix
    }
  }))).filter(Boolean)
  if (outputs.length === 0) return ''

  const joiner = typeof depth === 'number' && depth > -1 ? '\n\n' : '\n'
  return outputs.join(joiner)
}
