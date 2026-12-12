/**
 * tools 行：文件、搜索、git、shell 等能力 provider 与工具插件。
 *
 * 行顺序等价于拆分前 `@new-harness/base` 单函数里的挂载顺序：
 * fs-provider → fs-observation → subprocess → tool-fs → tool-search → tool-git
 * → jobs → workspace-snapshot → agent-messages → todo → ask-user → skills → mcp
 * → lsp → session-tools → memory → web → sandbox → shell-provider → tool-shell。
 *
 * provider 必须排在用它的工具前面：`tool-fs` 要 `ctx.fs`，`tool-shell` 要
 * `ctx.shell` 与 `ctx.subprocess`，`sandbox` 要在 `tool-shell` 之前把策略装上。
 * 每行原样包住拆分前的 `new X(ctx, opts)` / `mountX(ctx, opts)`；挂载函数返回的
 * disposer 直接交给行挂载契约，随 context dispose 级联。
 *
 * @module @new-harness/bundle-tools
 */

import { join } from 'node:path'
import type { Context } from 'cordis'
import type { BaseComposeInput } from '@new-harness/bundle-core'
import { LocalFsProvider } from '@new-harness/fs-local'
import { FsObservationPolicy } from '@new-harness/fs-observation'
import { mountGitTools } from '@new-harness/tool-git'
import { mountJobTools } from '@new-harness/jobs'
import { mountTaskTools } from '@new-harness/tasks'
import { mountWorkflowTool } from '@new-harness/workflow'
import { mountAgentMessages } from '@new-harness/agent-messages'
import { mountWorkspaceSnapshotTools } from '@new-harness/workspace-snapshot'
import { mountLspTools } from '@new-harness/lsp'
import { mountMcpTools } from '@new-harness/mcp'
import { mountMemoryTools } from '@new-harness/memory'
import { sandboxDenyFromConfig, sandboxAccessFromConfig } from '@new-harness/profile'
import type { ProfileBundle, RowMount } from '@new-harness/profile'
import {
  FullAccessSandboxProvider,
  LinuxBwrapSandboxProvider,
  LocalSandboxProvider,
  MacosSeatbeltSandboxProvider,
  UnavailableSandboxProvider,
} from '@new-harness/sandbox-local'
import { WindowsLowSandboxProvider, WindowsOsSandboxProvider } from '@new-harness/sandbox-windows-low'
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
import { BrowserService } from '@new-harness/browser'
import { LocalBrowserProvider } from '@new-harness/browser-local'
import { mountBrowserTools } from '@new-harness/tool-browser'

/** 布尔开关行共用的 config schema：只有一个 `enabled`。 */
const ENABLED_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: Object.freeze({ enabled: Object.freeze({ type: 'boolean', default: true }) }),
  additionalProperties: false,
})

/** `sandbox` 行的 config schema；与 `profile` 能力行的同名配置同形。 */
const SANDBOX_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    enabled: Object.freeze({ type: 'boolean', default: true }),
    kind: Object.freeze({ enum: Object.freeze(['local', 'windows-low', 'os']), default: 'local' }),
    access: Object.freeze({
      enum: Object.freeze(['read-only', 'workspace-write', 'danger-full-access']),
      default: 'workspace-write',
      description: 'OS sandbox execution access; only used when kind is "os".',
    }),
    deny: Object.freeze({
      type: 'array',
      items: Object.freeze({ type: 'string', minLength: 1 }),
    }),
  }),
  additionalProperties: false,
})

/** `browser` / `tool-browser` 行的 config schema；缺省全部走 provider 默认值。 */
const BROWSER_CONFIG_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  type: 'object',
  properties: Object.freeze({
    enabled: Object.freeze({ type: 'boolean', default: true }),
    executablePath: Object.freeze({ type: 'string' }),
    timeoutMs: Object.freeze({ type: 'number' }),
    waitMs: Object.freeze({ type: 'number' }),
    width: Object.freeze({ type: 'number' }),
    height: Object.freeze({ type: 'number' }),
    maxChars: Object.freeze({ type: 'number' }),
  }),
  additionalProperties: false,
})

/**
 * 从行 config 里取一个数字字段；不是有限正数时省略。
 * @param config - 行配置。
 * @param key - 字段名。
 * @returns 合法数字或 undefined。
 */
function numberField(
  config: Readonly<Record<string, unknown>> | undefined,
  key: string,
): number | undefined {
  const value = config?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/**
 * 读开关行的 `enabled`：行 config 优先，没写时回落到入口选项。
 * @param config - `compose` 交给该行的配置。
 * @param fallback - 入口选项里的同名字段；只有显式 false 才关闭。
 * @returns 该能力是否挂载。
 */
function rowEnabled(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: boolean | undefined,
): boolean {
  const enabled = config?.enabled
  if (typeof enabled === 'boolean') return enabled
  return fallback !== false
}

/**
 * 读 `sandbox` 行的实现选择：行 config 优先，没写时回落到入口选项。
 *
 * 语义在 `@new-harness/profile` 的 `sandboxAccessFromConfig()`：组装期要把行 config
 * 折回入口选项（`subprocess` 行只读选项），两处必须是同一份映射。
 * @param config - 行配置里的 `enabled` / `kind`。
 * @param fallback - 入口选项的 `sandbox`。
 * @returns `false` 关闭、`'windows-low'` 低完整性、`true` 本地策略即入口的缺省。
 */
function sandboxAccess(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: boolean | 'windows-low' | undefined,
): boolean | 'windows-low' | undefined {
  return sandboxAccessFromConfig(config, fallback)
}

/**
 * 读 `sandbox` 行的拒绝子串：行 config 优先，没写时回落到入口选项。
 * @param config - 行配置里的 `deny`。
 * @param fallback - 入口选项的 `sandboxDeny`。
 * @returns 拒绝子串；都没指定时为 undefined。
 */
function sandboxDeny(
  config: Readonly<Record<string, unknown>> | undefined,
  fallback: readonly string[] | undefined,
): readonly string[] | undefined {
  return sandboxDenyFromConfig(config, fallback)
}

/**
 * 读 `sandbox` 行 config 里的 OS 文件访问级别。
 *
 * 缺省 `workspace-write`；只认三个合法值，拼错由 profile 的 schema 校验报错，
 * 直接 compose 写坏时按缺省处理而不是静默放宽。
 * @param config - 行配置。
 * @returns 生效文件访问级别。
 */
function sandboxAccessFromRow(
  config: Readonly<Record<string, unknown>> | undefined,
): 'read-only' | 'workspace-write' | 'danger-full-access' {
  const access = config?.access
  return access === 'read-only' || access === 'danger-full-access' || access === 'workspace-write'
    ? access
    : 'workspace-write'
}

/**
 * 挂载平台对应的 OS 级 sandbox provider。
 *
 * `danger-full-access` 显式挂 full-access provider；平台没有 OS 实现时挂一个
 * 总是 `SANDBOX_UNAVAILABLE` 的 provider，而不是让 shell 裸跑。
 * @param ctx - 目标 context。
 * @param input - 根目录与拒绝子串。
 * @param access - 生效文件访问级别。
 */
function mountOsSandbox(
  ctx: Context,
  root: string,
  access: 'read-only' | 'workspace-write' | 'danger-full-access',
  deny: readonly string[] | undefined,
): void {
  if (access === 'danger-full-access') {
    new FullAccessSandboxProvider(ctx, { root, ...(deny === undefined ? {} : { deny }) })
    return
  }
  if (process.platform === 'win32') {
    new WindowsOsSandboxProvider(ctx, { root, access, ...(deny === undefined ? {} : { deny }) })
    return
  }
  if (process.platform === 'linux') {
    new LinuxBwrapSandboxProvider(ctx, { root, access, ...(deny === undefined ? {} : { deny }) })
    return
  }
  if (process.platform === 'darwin') {
    new MacosSeatbeltSandboxProvider(ctx, { root, access, ...(deny === undefined ? {} : { deny }) })
    return
  }
  new UnavailableSandboxProvider(
    ctx,
    `OS-level sandbox is not implemented on "${process.platform}"; use Linux (bubblewrap), macOS (sandbox-exec) or Windows (ACL runner), or select danger-full-access explicitly.`,
  )
}

/**
 * tools 行：能力 provider 与工具插件。
 *
 * 所有行读 `input.cwd` / `input.home` / `input.options`。
 *
 * 带 `configSchema` 的行会消费 `compose` 传进来的 `config`（第三个参数）：行
 * config 优先，没写的字段回落到 `input.options`，因此不传 profile 时行为与
 * 之前完全一致。
 */
export const rows: readonly RowMount<BaseComposeInput>[] = Object.freeze([
  {
    id: 'fs-provider',
    mount: (ctx, input) => {
      // 附件落在 home 下：文件附件的内容只能按引用里的路径读，home 不在工作区
      // 内时这里把它放进只读根，写仍然只在工作区内。
      const attachments = ctx.get('attachments')
      new LocalFsProvider(ctx, {
        root: input.cwd,
        ...(attachments === undefined ? {} : { extraReadRoots: [attachments.fileDirectory] }),
      })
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
    mount: (ctx, input) => {
      const attachments = ctx.get('attachments')
      return mountFsTools(ctx, {
        cwd: input.cwd,
        ...(attachments === undefined ? {} : { readRoots: [attachments.fileDirectory] }),
      })
    },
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
    id: 'tasks',
    mount: async (ctx, input) => await mountTaskTools(ctx, { home: input.home, cwd: input.cwd }),
  },
  {
    id: 'workflow',
    mount: (ctx, input) => mountWorkflowTool(ctx, { cwd: input.cwd }),
  },
  {
    id: 'workspace-snapshot',
    mount: (ctx, input) => mountWorkspaceSnapshotTools(ctx, {
      home: input.home,
      cwd: input.cwd,
    }),
  },
  {
    id: 'agent-messages',
    mount: (ctx, input) => mountAgentMessages(ctx, { home: input.home }),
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
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: async (ctx, input, config) => {
      const skills = rowEnabled(config, input.options.skills)
        ? await loadSkills(join(input.home, 'skills'))
        : []
      return mountSkillTools(ctx, skills)
    },
  },
  {
    id: 'mcp',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: async (ctx, input, config) => rowEnabled(config, input.options.mcp)
      ? await mountMcpTools(ctx, input.home)
      : undefined,
  },
  {
    id: 'lsp',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: async (ctx, input, config) => rowEnabled(config, input.options.lsp)
      ? await mountLspTools(ctx, { home: input.home, cwd: input.cwd })
      : undefined,
  },
  {
    id: 'session-tools',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => rowEnabled(config, input.options.sessionTools)
      ? mountSessionTools(ctx, { home: input.home })
      : undefined,
  },
  {
    id: 'memory',
    configSchema: ENABLED_CONFIG_SCHEMA,
    mount: (ctx, input, config) => rowEnabled(config, input.options.memory)
      ? mountMemoryTools(ctx, { home: input.home })
      : undefined,
  },
  {
    id: 'web',
    mount: (ctx, input) => mountWebTools(ctx, {
      ...(input.options.search === undefined ? {} : { search: input.options.search }),
    }),
  },
  {
    id: 'browser',
    configSchema: BROWSER_CONFIG_SCHEMA,
    mount: (ctx, _input, config) => {
      if (!rowEnabled(config, true)) return
      const browser = new BrowserService(ctx)
      browser.registerProvider(new LocalBrowserProvider({
        ...(typeof config?.executablePath === 'string' && config.executablePath !== ''
          ? { executablePath: config.executablePath }
          : {}),
        ...(numberField(config, 'timeoutMs') === undefined ? {} : { timeoutMs: numberField(config, 'timeoutMs') }),
        ...(numberField(config, 'waitMs') === undefined ? {} : { waitMs: numberField(config, 'waitMs') }),
        ...(numberField(config, 'width') === undefined ? {} : { width: numberField(config, 'width') }),
        ...(numberField(config, 'height') === undefined ? {} : { height: numberField(config, 'height') }),
      }))
    },
  },
  {
    id: 'tool-browser',
    configSchema: BROWSER_CONFIG_SCHEMA,
    mount: (ctx, _input, config) => {
      if (!rowEnabled(config, true)) return
      // provider 行可能被 profile 单独禁用；没有 ctx.browser 时静默跳过，
      // 不声明 browser_* 工具，而不是让整个 harness 起不来。
      if (ctx.browser === undefined) return
      return mountBrowserTools(ctx, {
        ...(numberField(config, 'maxChars') === undefined ? {} : { maxChars: numberField(config, 'maxChars') }),
        ...(numberField(config, 'timeoutMs') === undefined ? {} : { timeoutMs: numberField(config, 'timeoutMs') }),
      })
    },
  },
  {
    id: 'sandbox',
    configSchema: SANDBOX_CONFIG_SCHEMA,
    mount: (ctx, input, config) => {
      const kind = config?.kind
      if (kind === 'os') {
        // deny 对 OS provider 同语义：行 config 优先，没写时回落到选项。
        const deny = sandboxDeny(config, input.options.sandboxDeny)
        mountOsSandbox(ctx, input.cwd, sandboxAccessFromRow(config), deny)
        return
      }
      const access = sandboxAccess(config, input.options.sandbox)
      if (access === false) return
      // deny 对两种实现同语义：行 config 优先，没写时回落到选项。
      // windows-low 只限制写、不限制命令，护栏不能只在 local 分支生效。
      const deny = sandboxDeny(config, input.options.sandboxDeny)
      if (access === 'windows-low') {
        new WindowsLowSandboxProvider(ctx, {
          root: input.cwd,
          labelRoot: true,
          ...(deny === undefined ? {} : { deny }),
        })
      } else {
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
