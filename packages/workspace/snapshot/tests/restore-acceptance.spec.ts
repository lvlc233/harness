/**
 * 工作区快照验收：默认组合挂载的四个工具在真实临时目录上跑 create → diff → restore，
 * 覆盖排除目录、符号链接、单文件上限、审批失败关闭与跨进程可读。
 *
 * 断言只看工具结果文本、真实文件内容与 <home>/workspace-snapshots 下的 manifest 事实，
 * 不看 mtime，不看模型回复。
 */
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createHarness } from '@new-harness/base'
import type { Harness } from '@new-harness/base'
import type { LlmProvider } from '@new-harness/llm'

type ScriptedStep = { tool?: { name: string; arguments: Record<string, unknown> }; text?: string }

type Workspace = { root: string; home: string; cwd: string }

type ToolResult = { content: string; isError?: boolean }

/** 记录事件按类型取出 payload；record 的 data 是联合类型，这里按文档字段收窄。 */
function recordEvents<T>(events: readonly { seq: number; type: string; data: unknown }[], type: string): { seq: number; data: T }[] {
  return events.filter((event) => event.type === type).map((event) => ({ seq: event.seq, data: event.data as T }))
}

type Manifest = {
  id: string
  root: string
  excludes: string[]
  limits: { maxFileBytes: number; maxTotalBytes: number }
  files: { path: string; sha256: string; size: number; permissions: number }[]
  skipped: { path: string; reason: string }[]
  stats: { fileCount: number; totalBytes: number; skippedCount: number }
}

type ApprovalLike = { command: string; cwd: string; tool?: string; kind?: string }

let callSeq = 0

async function makeWorkspace(): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), 'snapshot-acceptance-'))
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  await mkdir(home)
  await mkdir(cwd)
  return { root, home, cwd }
}

/**
 * 默认组合的 harness：ctx.approval 由 approve 回调提供；不传 approve 表示没有审批通道。
 * provider 只按脚本吐事件。
 */
async function openHarness(
  workspace: Workspace,
  script: ScriptedStep[],
  approve?: (request: ApprovalLike) => Promise<boolean>,
): Promise<Harness> {
  return createHarness({
    cwd: workspace.cwd,
    home: workspace.home,
    route: { provider: 'stub', model: 'stub-1' },
    llmFactory: (): LlmProvider => ({
      async *stream() {
        const step = script.shift()
        if (step?.tool !== undefined) {
          callSeq += 1
          yield { type: 'tool-call', callId: `call-${callSeq}`, name: step.tool.name, arguments: JSON.stringify(step.tool.arguments) }
          yield { type: 'done', finishReason: 'tool-calls' }
          return
        }
        yield { type: 'text-delta', text: step?.text ?? 'ok' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }),
    ...(approve === undefined ? {} : { approve: (request: unknown) => approve(request as ApprovalLike) }),
    sandbox: true,
    skills: false,
    mcp: false,
    lsp: false,
    plugins: false,
    subagents: false,
    team: false,
    schedule: false,
    feedback: false,
    goal: false,
    memory: false,
    sessionTools: false,
  })
}

/** 让模型发一个工具调用，返回该轮的 tool/result。 */
async function toolTurn(harness: Harness, script: ScriptedStep[], name: string, args: Record<string, unknown>): Promise<ToolResult> {
  script.push({ tool: { name, arguments: args } }, { text: 'ok' })
  const before = harness.record.seq
  harness.agent.send({ content: name })
  await harness.agent.whenIdle()
  const results = recordEvents<ToolResult>(harness.record.events().slice(before), 'tool/result').map((event) => event.data)
  assert.equal(results.length, 1, `${name} 应只产生一个 tool/result`)
  return results[0]
}

async function toolTurnText(harness: Harness, script: ScriptedStep[], name: string, args: Record<string, unknown>): Promise<string> {
  const result = await toolTurn(harness, script, name, args)
  assert.equal(result.isError ?? false, false, `${name} 不应失败：${result.content}`)
  return result.content
}

/** 从 create 结果里取快照 id 与计数。 */
function parseCreate(content: string): { id: string; files: number; bytes: number; skipped: number } {
  const match = /^snapshot (\S+)\s+\S+\s+files=(\d+) bytes=(\d+) skipped=(\d+)$/.exec(content.trim())
  assert.ok(match !== null, `create 结果形状不符合文档：${content}`)
  return { id: match[1], files: Number(match[2]), bytes: Number(match[3]), skipped: Number(match[4]) }
}

async function readManifest(workspace: Workspace, id: string): Promise<Manifest> {
  const text = await readFile(join(workspace.home, 'workspace-snapshots', id, 'manifest.json'), 'utf8')
  return JSON.parse(text) as Manifest
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch {
    return false
  }
}

test('create → diff → restore：恢复被改/被删的文件，默认保留新增文件，deleteExtra 才删除', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const harness = await openHarness(workspace, script, async () => true)
  try {
    await mkdir(join(workspace.cwd, 'sub'))
    await writeFile(join(workspace.cwd, 'a.txt'), 'one')
    await writeFile(join(workspace.cwd, 'sub', 'b.txt'), 'two')

    const created = parseCreate(await toolTurnText(harness, script, 'workspace_snapshot_create', {}))
    assert.match(created.id, /^snap-[A-Za-z0-9._-]+$/)
    assert.equal(created.files, 2)
    assert.equal(created.bytes, 6)
    assert.equal(created.skipped, 0)

    const listed = await toolTurnText(harness, script, 'workspace_snapshot_list', {})
    assert.match(listed, new RegExp(`^snapshot ${created.id}\\s`))

    // 改一个、删一个、加一个。
    await writeFile(join(workspace.cwd, 'a.txt'), 'one changed')
    await unlink(join(workspace.cwd, 'sub', 'b.txt'))
    await writeFile(join(workspace.cwd, 'c.txt'), 'three')

    const diff = await toolTurnText(harness, script, 'workspace_snapshot_diff', { id: created.id })
    const diffLines = diff.split('\n')
    assert.match(diffLines[0], new RegExp(`^snapshot ${created.id}\\s+added=1 modified=1 deleted=1$`))
    assert.deepEqual(diffLines.slice(1), ['+ c.txt', '~ a.txt', '- sub/b.txt'], 'diff 必须按 新增/修改/删除 三组列出真实路径')

    const restored = await toolTurnText(harness, script, 'workspace_snapshot_restore', { id: created.id })
    const restoreLines = restored.split('\n')
    assert.match(restoreLines[0], /^restore \S+\s+changed=1 restored=1 unchanged=0 kept=1 deleted=0$/)
    assert.deepEqual(restoreLines.slice(1), ['changed: a.txt', 'restored: sub/b.txt', 'kept: c.txt'])
    assert.equal(await readFile(join(workspace.cwd, 'a.txt'), 'utf8'), 'one', '被改的文件恢复成快照内容')
    assert.equal(await readFile(join(workspace.cwd, 'sub', 'b.txt'), 'utf8'), 'two', '被删的文件恢复成快照内容')
    assert.equal(await readFile(join(workspace.cwd, 'c.txt'), 'utf8'), 'three', '默认不删除快照之后新增的文件')

    const restoredExtra = await toolTurnText(harness, script, 'workspace_snapshot_restore', { id: created.id, deleteExtra: true })
    const restoreExtraLines = restoredExtra.split('\n')
    assert.match(restoreExtraLines[0], /^restore \S+\s+changed=0 restored=0 unchanged=2 kept=0 deleted=1$/)
    assert.deepEqual(restoreExtraLines.slice(1), ['deleted: c.txt'])
    assert.equal(await exists(join(workspace.cwd, 'c.txt')), false, 'deleteExtra 必须真的删除新增文件')

    const manifest = await readManifest(workspace, created.id)
    assert.deepEqual(manifest.files.map((file) => file.path), ['a.txt', 'sub/b.txt'])
    assert.equal(manifest.stats.fileCount, 2)
    assert.equal(manifest.stats.totalBytes, 6)
    assert.equal(manifest.root.toLowerCase(), workspace.cwd.toLowerCase())
  } finally {
    await harness.dispose()
    await rm(workspace.root, { recursive: true, force: true })
  }
})

test('默认排除目录不进 manifest/list/diff，也不会被恢复或删除', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const harness = await openHarness(workspace, script, async () => true)
  try {
    await writeFile(join(workspace.cwd, 'a.txt'), 'one')
    for (const [dir, file] of [['.git', 'x'], ['node_modules', 'y'], ['.harness', 'z']] as const) {
      await mkdir(join(workspace.cwd, dir))
      await writeFile(join(workspace.cwd, dir, file), dir)
    }

    const created = parseCreate(await toolTurnText(harness, script, 'workspace_snapshot_create', {}))
    assert.equal(created.files, 1, '只应记录 a.txt')
    const manifest = await readManifest(workspace, created.id)
    assert.deepEqual(manifest.files.map((file) => file.path), ['a.txt'])
    for (const excluded of ['.git', 'node_modules', '.harness']) {
      assert.ok(manifest.excludes.includes(excluded), `默认排除必须包含 ${excluded}`)
      assert.equal(manifest.files.some((file) => file.path.startsWith(`${excluded}/`)), false)
    }
    const listed = await toolTurnText(harness, script, 'workspace_snapshot_list', {})
    assert.doesNotMatch(listed, /\.git|node_modules|\.harness/)

    // 排除目录内部的增删都不算工作区变化，restore 也不碰它们。
    await unlink(join(workspace.cwd, '.git', 'x'))
    await writeFile(join(workspace.cwd, 'node_modules', 'late.js'), 'late')
    await writeFile(join(workspace.cwd, '.harness', 'late.json'), '{}')

    const diff = await toolTurnText(harness, script, 'workspace_snapshot_diff', { id: created.id })
    assert.match(diff.split('\n')[0], /added=0 modified=0 deleted=0/)
    assert.match(diff, /\(no changes\)/)

    const restored = await toolTurnText(harness, script, 'workspace_snapshot_restore', { id: created.id, deleteExtra: true })
    assert.match(restored.split('\n')[0], /changed=0 restored=0 unchanged=1 kept=0 deleted=0/)
    assert.equal(await exists(join(workspace.cwd, '.git', 'x')), false, '排除目录里的文件不得被恢复')
    assert.equal(await readFile(join(workspace.cwd, 'node_modules', 'late.js'), 'utf8'), 'late', '排除目录里的新增不得被删除')
    assert.equal(await readFile(join(workspace.cwd, '.harness', 'late.json'), 'utf8'), '{}')
  } finally {
    await harness.dispose()
    await rm(workspace.root, { recursive: true, force: true })
  }
})

test('符号链接被跳过并记录、单文件超过 4 MiB 记录 too-large，restore 不跟随链接', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const outside = join(workspace.root, 'outside')
  await mkdir(outside)
  const outsideFile = join(outside, 'target.txt')
  await writeFile(outsideFile, 'outside')
  const harness = await openHarness(workspace, script, async () => true)
  try {
    await writeFile(join(workspace.cwd, 'a.txt'), 'one')
    await symlink(outside, join(workspace.cwd, 'dir-link'), 'junction')
    await symlink(outsideFile, join(workspace.cwd, 'file-link.txt'), 'file')
    await writeFile(join(workspace.cwd, 'big.bin'), Buffer.alloc(5 * 1024 * 1024, 97))

    const created = parseCreate(await toolTurnText(harness, script, 'workspace_snapshot_create', {}))
    assert.equal(created.files, 1)
    assert.equal(created.skipped, 3, '两个链接与一个超大文件都应记进 skipped')

    const manifest = await readManifest(workspace, created.id)
    assert.deepEqual(manifest.files.map((file) => file.path), ['a.txt'])
    assert.equal(manifest.limits.maxFileBytes, 4 * 1024 * 1024)
    const skipped = new Map(manifest.skipped.map((entry) => [entry.path, entry.reason]))
    assert.equal(skipped.get('dir-link'), 'symlink')
    assert.equal(skipped.get('file-link.txt'), 'symlink')
    assert.equal(skipped.get('big.bin'), 'too-large')

    // 链接目标被删掉之后 restore 也不得顺着链接重建或写回。
    await rm(outside, { recursive: true, force: true })
    const restored = await toolTurnText(harness, script, 'workspace_snapshot_restore', { id: created.id })
    assert.match(restored.split('\n')[0], /^restore \S+\s+changed=0 restored=0 unchanged=1 kept=0 deleted=0$/)
    assert.equal(await exists(outsideFile), false, 'restore 不得跟随链接写回工作区外部')
    const linkStat = await lstat(join(workspace.cwd, 'file-link.txt'))
    assert.equal(linkStat.isSymbolicLink(), true, '链接本身不得被替换成普通文件')
  } finally {
    await harness.dispose()
    await rm(workspace.root, { recursive: true, force: true })
  }
})

test('restore 必须过审批：拒绝或无通道都不写文件，允许后按快照写回', async () => {
  const workspace = await makeWorkspace()
  const script: ScriptedStep[] = []
  const approved: ApprovalLike[] = []
  const harness = await openHarness(workspace, script, async () => true)
  let id = ''
  try {
    await writeFile(join(workspace.cwd, 'a.txt'), 'one')
    id = parseCreate(await toolTurnText(harness, script, 'workspace_snapshot_create', {})).id
    await writeFile(join(workspace.cwd, 'a.txt'), 'changed')
  } finally {
    await harness.dispose()
  }

  try {
    // 明确拒绝：工具报错，文件不动。
    const denyScript: ScriptedStep[] = []
    const denyHarness = await openHarness(workspace, denyScript, async () => false)
    try {
      const denied = await toolTurn(denyHarness, denyScript, 'workspace_snapshot_restore', { id })
      assert.equal(denied.isError, true, `拒绝时 restore 必须失败：${denied.content}`)
      assert.match(denied.content, /denied by approval/)
      assert.equal(await readFile(join(workspace.cwd, 'a.txt'), 'utf8'), 'changed', '拒绝时不得写任何文件')
    } finally {
      await denyHarness.dispose()
    }

    // 没有审批通道：失败关闭。
    const missingScript: ScriptedStep[] = []
    const noChannelHarness = await openHarness(workspace, missingScript)
    try {
      const noChannel = await toolTurn(noChannelHarness, missingScript, 'workspace_snapshot_restore', { id })
      assert.equal(noChannel.isError, true, `无通道时 restore 必须失败：${noChannel.content}`)
      assert.match(noChannel.content, /no approval channel/i)
      assert.equal(await readFile(join(workspace.cwd, 'a.txt'), 'utf8'), 'changed', '无通道时不得写任何文件')
    } finally {
      await noChannelHarness.dispose()
    }

    // 允许：写回，并且审批请求带命令、cwd 与工具名。
    const allowScript: ScriptedStep[] = []
    const allowHarness = await openHarness(workspace, allowScript, async (request) => {
      approved.push(request)
      return true
    })
    try {
      const restored = await toolTurnText(allowHarness, allowScript, 'workspace_snapshot_restore', { id })
      assert.match(restored.split('\n')[0], /changed=1/)
      assert.equal(await readFile(join(workspace.cwd, 'a.txt'), 'utf8'), 'one', '允许后必须按快照写回')
    } finally {
      await allowHarness.dispose()
    }

    assert.equal(approved.length, 1, 'restore 必须先问一次审批')
    assert.equal(approved[0].command, `workspace-snapshot restore ${id}`)
    assert.equal(approved[0].tool, 'workspace_snapshot_restore')
    assert.equal(approved[0].cwd, workspace.cwd)
  } finally {
    await rm(workspace.root, { recursive: true, force: true })
  }
})

test('跨进程可读：另一个 harness 只靠同一个 home/cwd 就能 list/diff/restore', async () => {
  const workspace = await makeWorkspace()
  const firstScript: ScriptedStep[] = []
  const first = await openHarness(workspace, firstScript, async () => true)
  let id = ''
  try {
    await writeFile(join(workspace.cwd, 'a.txt'), 'one')
    id = parseCreate(await toolTurnText(first, firstScript, 'workspace_snapshot_create', {})).id
    await writeFile(join(workspace.cwd, 'a.txt'), 'two')
  } finally {
    await first.dispose()
  }

  try {
    const secondScript: ScriptedStep[] = []
    const second = await openHarness(workspace, secondScript, async () => true)
    try {
      const listed = await toolTurnText(second, secondScript, 'workspace_snapshot_list', {})
      assert.match(listed, new RegExp(`^snapshot ${id}\\s`), '新进程必须能列出磁盘上的快照')

      const diff = await toolTurnText(second, secondScript, 'workspace_snapshot_diff', { id })
      assert.match(diff.split('\n')[0], /added=0 modified=1 deleted=0/)

      const restored = await toolTurnText(second, secondScript, 'workspace_snapshot_restore', { id })
      assert.match(restored.split('\n')[0], /changed=1/)
      assert.equal(await readFile(join(workspace.cwd, 'a.txt'), 'utf8'), 'one')
    } finally {
      await second.dispose()
    }
  } finally {
    await rm(workspace.root, { recursive: true, force: true })
  }
})
