/**
 * tools 行：文件、搜索、git、shell 等能力 provider 与工具插件。
 *
 * 行顺序等价于拆分前 `@new-harness/base` 单函数里的挂载顺序：
 * fs-provider → fs-observation → subprocess → tool-fs → tool-search → tool-git
 * → jobs → todo → ask-user → skills → mcp → lsp → session-tools → memory → web
 * → sandbox → shell-provider → tool-shell。
 *
 * provider 必须排在用它的工具前面：`tool-fs` 要 `ctx.fs`，`tool-shell` 要
 * `ctx.shell` 与 `ctx.subprocess`，`sandbox` 要在 `tool-shell` 之前把策略装上。
 * 每行原样包住拆分前的 `new X(ctx, opts)` / `mountX(ctx, opts)`；挂载函数返回的
 * disposer 直接交给行挂载契约，随 context dispose 级联。
 *
 * @module @new-harness/bundle-tools
 */

import { join } from 'node:path'
import type { BaseComposeInput } from '@new-harness/bundle-core'
import { LocalFsProvider } from '@new-harness/fs-local'
import { FsObservationPolicy } from '@new-harness/fs-observation'
import { mountGitTools } from '@new-harness/tool-git'
import { mountJobTools } from '@new-harness/jobs'
import { mountLspTools } from '@new-harness/lsp'
import { mountMcpTools } from '@new-harness/mcp'
import { mountMemoryTools } from '@new-harness/memory'
import type { ProfileBundle, RowMount } from '@new-harness/profile'
import { LocalSandboxProvider } from '@new-harness/sandbox-local'
import { WindowsLowSandboxProvider } from '@new-harness/sandbox-windows-low'
import { LocalShellProvider } from '@new-harness/shell-local'
import { loadSkills, mountSkillTools } from '@new-harness/skill'
import { LocalSubprocessProvider } from '@new-harness/subprocess-local'
import { WindowsLowSubprocessProvider } from '@new-harness/subprocess-windows-low'
import { mountAskUserTool } from '@new-harness/tool-ask-user'
import { mountFsTools } from '@new-harness/tool-fs'
import { mountSearchTools } from '@new-harness/tool-search'
import { mountSessionTools } from '@new-harness/tool-session'
import { mountShellTool } from '@new-harness/tool-shell'
import { mountTodoTools } from '@new-harness/tool-todo'
import { mountWebTools } from '@new-harness/tool-web'

/**
 * tools 行：能力 provider 与工具插件。
 *
 * 所有行读 `input.cwd` / `input.home` / `input.options`；`sandbox` 行还读
 * `state.preset`（preset 的 `sandboxDeny` 是选项缺省的后备），所以入口必须先
 * 跑完 core 包的 `session` 行再挂这一批。
 */
export const rows: readonly RowMount<BaseComposeInput>[] = Object.freeze([
  {
    id: 'fs-provider',
    mount: (ctx, input) => {
      new LocalFsProvider(ctx, { root: input.cwd })
    },
  },
  {
    id: 'fs-observation',
    mount: (ctx) => {
      new FsObservationPolicy(ctx)
    },
  },
  {
    id: 'subprocess',
    mount: (ctx, input) => {
      if (input.options.sandbox === 'windows-low') {
        new WindowsLowSubprocessProvider(ctx, { root: input.cwd })
      } else {
        new LocalSubprocessProvider(ctx)
      }
    },
  },
  {
    id: 'tool-fs',
    mount: (ctx, input) => mountFsTools(ctx, { cwd: input.cwd }),
  },
  {
    id: 'tool-search',
    mount: (ctx, input) => mountSearchTools(ctx, { cwd: input.cwd }),
  },
  {
    id: 'tool-git',
    mount: (ctx, input) => mountGitTools(ctx, { cwd: input.cwd }),
  },
  {
    id: 'jobs',
    mount: (ctx, input) => mountJobTools(ctx, { cwd: input.cwd }),
  },
  {
    id: 'todo',
    mount: (ctx) => mountTodoTools(ctx),
  },
  {
    id: 'ask-user',
    mount: (ctx, input) => input.options.ask === undefined
      ? undefined
      : mountAskUserTool(ctx, { ask: input.options.ask }),
  },
  {
    id: 'skills',
    mount: async (ctx, input) => {
      const skills = input.options.skills === false ? [] : await loadSkills(join(input.home, 'skills'))
      return mountSkillTools(ctx, skills)
    },
  },
  {
    id: 'mcp',
    mount: async (ctx, input) => input.options.mcp === false ? undefined : await mountMcpTools(ctx, input.home),
  },
  {
    id: 'lsp',
    mount: async (ctx, input) => input.options.lsp === false
      ? undefined
      : await mountLspTools(ctx, { home: input.home, cwd: input.cwd }),
  },
  {
    id: 'session-tools',
    mount: (ctx, input) => input.options.sessionTools === false
      ? undefined
      : mountSessionTools(ctx, { home: input.home }),
  },
  {
    id: 'memory',
    mount: (ctx, input) => input.options.memory === false
      ? undefined
      : mountMemoryTools(ctx, { home: input.home }),
  },
  {
    id: 'web',
    mount: (ctx, input) => mountWebTools(ctx, {
      ...(input.options.search === undefined ? {} : { search: input.options.search }),
    }),
  },
  {
    id: 'sandbox',
    mount: (ctx, input) => {
      if (input.options.sandbox === 'windows-low') {
        new WindowsLowSandboxProvider(ctx, { root: input.cwd, labelRoot: true })
      } else if (input.options.sandbox !== false) {
        const deny = input.options.sandboxDeny ?? input.state.preset?.sandboxDeny
        new LocalSandboxProvider(ctx, {
          root: input.cwd,
          ...(deny === undefined ? {} : { deny }),
        })
      }
    },
  },
  {
    id: 'shell-provider',
    mount: (ctx, input) => {
      new LocalShellProvider(ctx, { cwd: input.cwd })
    },
  },
  {
    id: 'tool-shell',
    mount: (ctx, input) => mountShellTool(ctx, { cwd: input.cwd }),
  },
])

/** 供 profile 的 `loadBundles()` 使用：tools 行作为独立 bundle 的声明。 */
export const profileBundle: ProfileBundle<BaseComposeInput> = Object.freeze({
  id: '@new-harness/bundle-tools',
  rows,
})
