import { FILTERING, OPTIONS, UNIVERSAL_OPTIONS } from '@pnpm/cli.common-cli-options-help'
import { docsUrl } from '@pnpm/cli.utils'
import { types as allTypes } from '@pnpm/config.reader'
import { whyForPackages } from '@pnpm/deps.inspection.list'
import { PnpmError } from '@pnpm/error'
import { pick } from 'ramda'
import { renderHelp } from 'render-help'

import { BASE_RC_OPTION_KEYS, computeInclude, determineReportAs, groupWorkspaceProjectDirs, mergeWorkspaceOutputs, renderWorkspaceInspection, resolveFinders, SHARED_CLI_HELP_OPTIONS } from './common.js'
import { EXCLUDE_PEERS_HELP, type ListCommandOptions } from './list.js'

export function rcOptionsTypes (): Record<string, unknown> {
  return pick([...BASE_RC_OPTION_KEYS, 'depth', 'lockfile-only'], allTypes)
}

export const cliOptionsTypes = (): Record<string, unknown> => ({
  ...rcOptionsTypes(),
  'exclude-peers': Boolean,
  recursive: Boolean,
  'find-by': [String, Array],
})

export { shorthands } from './common.js'

export const commandNames = ['why']

export const recursiveByDefault = true

export function help (): string {
  return renderHelp({
    description: `Shows the packages that depend on <pkg>
For example: pnpm why babel-* eslint-*`,
    descriptionLists: [
      {
        title: 'Options',

        list: [
          ...SHARED_CLI_HELP_OPTIONS,
          {
            description: 'Max display depth of the reverse dependency tree',
            name: '--depth <number>',
          },
          {
            description: 'Read dependency information from the lockfile without checking node_modules',
            name: '--lockfile-only',
          },
          EXCLUDE_PEERS_HELP,
          OPTIONS.globalDir,
          ...UNIVERSAL_OPTIONS,
        ],
      },
      FILTERING,
    ],
    url: docsUrl('why'),
    usages: [
      'pnpm why <pkg> ...',
    ],
  })
}

export async function handler (
  opts: ListCommandOptions,
  params: string[]
): Promise<string> {
  if (params.length === 0 && opts.findBy == null) {
    throw new PnpmError('MISSING_PACKAGE_NAME', '`pnpm why` requires the package name or --find-by=<finder-name>')
  }

  const include = computeInclude(opts)
  const lockfileDir = opts.lockfileDir ?? opts.dir
  const reportAs = determineReportAs(opts)
  const depth = opts.cliOptions?.['depth'] as number | undefined

  const projectPaths = opts.recursive && opts.selectedProjectsGraph
    ? Object.keys(opts.selectedProjectsGraph)
    : [opts.dir]

  if (opts.allWorkspaces && opts.workspaceProjectContexts) {
    const selectedProjectPaths = new Set(projectPaths)
    const projectDirsByWorkspace = groupWorkspaceProjectDirs(opts.workspaceProjectContexts)
    const outputs = await Promise.all(opts.workspaceProjectContexts.map(async (context) => {
      const paths = (context.selectedProjectDirs ?? context.projectDirs)
        .filter((projectDir) => selectedProjectPaths.has(projectDir))
      if (paths.length === 0) return { output: '', workspaceDir: context.workspaceDir }

      return {
        output: await renderWorkspaceInspection(
          context.workspaceDir,
          opts.workspaceDir ?? opts.dir,
          () => whyForPackages(params, paths, {
            depth,
            include,
            long: opts.long,
            lockfileDir: context.lockfileDir,
            reportAs,
            modulesDir: context.modulesDir,
            virtualStoreDir: context.virtualStoreDir,
            virtualStoreDirMaxLength: context.virtualStoreDirMaxLength ?? opts.virtualStoreDirMaxLength,
            checkWantedLockfileOnly: opts.lockfileOnly,
            includeLinkedWorkspaceImporters: true,
            allowedWorkspaceProjectDirs: projectDirsByWorkspace.get(context.workspaceDir),
            finders: resolveFinders({ findBy: opts.findBy, finders: context.finders }),
          })
        ),
        workspaceDir: context.workspaceDir,
      }
    }))

    return mergeWorkspaceOutputs(outputs, reportAs)
  }

  return whyForPackages(params, projectPaths, {
    depth,
    include,
    long: opts.long,
    lockfileDir,
    reportAs,
    modulesDir: opts.modulesDir,
    virtualStoreDir: opts.virtualStoreDir,
    virtualStoreDirMaxLength: opts.virtualStoreDirMaxLength,
    checkWantedLockfileOnly: opts.lockfileOnly,
    finders: resolveFinders(opts),
  })
}
