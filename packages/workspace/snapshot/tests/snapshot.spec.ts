/**
 * 工作区快照的契约测试（真实临时目录、真实文件）：
 *
 * - create → 修改 → diff → restore：默认保留快照后新增的文件，deleteExtra 才删；
 * - 排除目录、符号链接、单文件/总大小上限；
 * - restore 审批：拒绝与无审批通道都失败关闭，且一个字节都不改；
 * - 快照跨进程可读（子进程只凭 home/cwd 读 list 与 diff）；
 * - id 校验、缺失快照、不同工作区根；四个工具的渲染结果。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import { ApprovalService } from '@new-harness/approval'
import type { ApprovalRequest } from '@new-harness/approval'
import ToolRegistry from '@new-harness/tools'
import { WorkspaceSnapshotService, mountWorkspaceSnapshotTools } from '../src/index.ts'

/** 记录请求、按固定答案放行或拒绝的审批 provider。 */
class StubApproval extends ApprovalService {
  /** 收到的请求，按调用顺序。 */
  readonly seen: ApprovalRequest[] = []

  /**
   * @param ctx - 拥有该服务的 context。
   * @param allow - 固定返回值。
   */
  constructor(ctx: Context, readonly allow: boolean) {
    super(ctx)
  }

  /**
   * @param request - 审批请求。
   * @returns 固定的 allow；同时记下请求。
   */
  async decide(request: ApprovalRequest): Promise<boolean> {
    this.seen.push(request)
    return this.allow
  }
}

/** 一个已挂载的测试工作区。 */
interface Fixture {
  /** 挂载所用的 context。 */
  readonly ctx: Context
  /** 快照 home。 */
  readonly home: string
  /** 工作区根目录。 */
  readonly cwd: string
  /** 已注册的服务。 */
  readonly service: WorkspaceSnapshotService
  /** 审批 provider；没有通道时为 undefined。 */
  readonly approval: StubApproval | undefined
  /** 执行一个工具。 */
  readonly run: (name: string, input: unknown) => Promise<{ content: string; isError: boolean }>
  /** 卸载工具、释放 context 并删除临时目录。 */
  readonly cleanup: () => Promise<void>
}

/**
 * 起一个工作区快照测试夹具。
 * @param options - 审批策略、排除目录与大小上限。
 * @returns 夹具。
 */
async function boot(options: {
  approval?: 'allow' | 'deny' | 'none'
  excludes?: readonly string[]
  maxFileBytes?: number
  maxTotalBytes?: number
} = {}): Promise<Fixture> {
  const home = await mkdtemp(join(tmpdir(), 'ws-snapshot-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'ws-snapshot-cwd-'))
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  let approval: StubApproval | undefined
  if (options.approval === 'allow') approval = new StubApproval(ctx, true)
  if (options.approval === 'deny') approval = new StubApproval(ctx, false)
  const dispose = mountWorkspaceSnapshotTools(ctx, {
    home,
    cwd,
    ...(options.excludes === undefined ? {} : { excludes: options.excludes }),
    ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
    ...(options.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes }),
  })
  const run = async (name: string, input: unknown): Promise<{ content: string; isError: boolean }> => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    const result = execution.results[0]!
    return { content: result.content, isError: result.isError === true }
  }
  return {
    ctx,
    home,
    cwd,
    service: ctx.workspaceSnapshots,
    approval,
    run,
    cleanup: async () => {
      dispose()
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

/**
 * 建一个目录符号链接；Windows 下用不需要特权的 junction。
 * @param target - 目标目录。
 * @param path - 链接路径。
 */
async function makeDirectoryLink(target: string, path: string): Promise<void> {
  await symlink(target, path, process.platform === 'win32' ? 'junction' : 'dir')
}

/** 子进程调用结果。 */
interface ProcessResult {
  /** 退出码。 */
  readonly code: number | null
  /** stdout。 */
  readonly stdout: string
  /** stderr。 */
  readonly stderr: string
}

/**
 * 跑一个子进程并收集输出。
 * @param args - 参数（可执行文件是当前 node）。
 * @param cwd - 子进程工作目录。
 * @returns 退出码与输出。
 */
function runNode(args: readonly string[], cwd: string): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], { cwd })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

test('1) create → 修改 → diff → restore：默认保留快照后新增的文件', async () => {
  const fixture = await boot({ approval: 'allow' })
  try {
    await writeFile(join(fixture.cwd, 'a.txt'), 'one\n', 'utf8')
    await mkdir(join(fixture.cwd, 'sub'), { recursive: true })
    await writeFile(join(fixture.cwd, 'sub', 'b.txt'), 'two\n', 'utf8')

    const created = await fixture.service.create('before edit')
    assert.match(created.id, /^snap-\d+-[0-9a-f]{6}$/)
    assert.equal(created.label, 'before edit')
    assert.deepEqual([created.fileCount, created.skippedCount], [2, 0])
    // manifest 与 blobs 都落在 home 下的快照目录里。
    const manifestPath = join(fixture.service.storeDir, created.id, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      schemaVersion: number
      root: string
      files: { path: string; sha256: string; size: number; permissions: number }[]
    }
    assert.equal(manifest.schemaVersion, 1)
    assert.deepEqual(manifest.files.map((file) => file.path), ['a.txt', 'sub/b.txt'])
    assert.equal(manifest.files[0]?.sha256.length, 64)
    assert.deepEqual(
      (await readdir(join(fixture.service.storeDir, created.id, 'blobs'))).sort(),
      [...new Set(manifest.files.map((file) => file.sha256))].sort(),
    )

    await writeFile(join(fixture.cwd, 'a.txt'), 'changed\n', 'utf8')
    await writeFile(join(fixture.cwd, 'new.txt'), 'new\n', 'utf8')
    await rm(join(fixture.cwd, 'sub', 'b.txt'))

    const diff = await fixture.service.diff(created.id)
    assert.deepEqual(diff.added, ['new.txt'])
    assert.deepEqual(diff.modified, ['a.txt'])
    assert.deepEqual(diff.deleted, ['sub/b.txt'])

    const restored = await fixture.service.restore(created.id)
    assert.deepEqual(restored.changed, ['a.txt'])
    assert.deepEqual(restored.restored, ['sub/b.txt'])
    assert.deepEqual(restored.kept, ['new.txt'])
    assert.deepEqual(restored.deleted, [])
    assert.equal(restored.unchanged, 0)
    assert.equal(await readFile(join(fixture.cwd, 'a.txt'), 'utf8'), 'one\n')
    assert.equal(await readFile(join(fixture.cwd, 'sub', 'b.txt'), 'utf8'), 'two\n')
    assert.equal(await readFile(join(fixture.cwd, 'new.txt'), 'utf8'), 'new\n')

    // 恢复必须经过审批，请求里带动作与 id。
    assert.equal(fixture.approval?.seen.length, 1)
    const request = fixture.approval?.seen[0]
    assert.equal(request?.tool, 'workspace_snapshot_restore')
    assert.match(request?.command ?? '', new RegExp(`workspace-snapshot restore ${created.id}$`))
    assert.equal(request?.cwd, fixture.service.root)
  } finally {
    await fixture.cleanup()
  }
})

test('2) deleteExtra：经同一审批删除快照后新增的文件', async () => {
  const fixture = await boot({ approval: 'allow' })
  try {
    await writeFile(join(fixture.cwd, 'a.txt'), 'one\n', 'utf8')
    const created = await fixture.service.create()
    await writeFile(join(fixture.cwd, 'extra.txt'), 'extra\n', 'utf8')

    const result = await fixture.service.restore(created.id, { deleteExtra: true })
    assert.deepEqual(result.deleted, ['extra.txt'])
    assert.deepEqual(result.kept, [])
    await assert.rejects(() => readFile(join(fixture.cwd, 'extra.txt')), /ENOENT/)
    assert.match(fixture.approval?.seen[0]?.command ?? '', /--delete-extra$/)
  } finally {
    await fixture.cleanup()
  }
})

test('3) 排除目录：默认跳过 .git/node_modules/.harness，额外排除按目录名', async () => {
  const fixture = await boot({ approval: 'allow', excludes: ['ignored'] })
  try {
    await mkdir(join(fixture.cwd, '.git'), { recursive: true })
    await writeFile(join(fixture.cwd, '.git', 'config'), 'git\n', 'utf8')
    await mkdir(join(fixture.cwd, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(fixture.cwd, 'node_modules', 'pkg', 'index.js'), 'x\n', 'utf8')
    await mkdir(join(fixture.cwd, '.harness', 'sessions'), { recursive: true })
    await writeFile(join(fixture.cwd, '.harness', 'sessions', 's.jsonl'), '{}\n', 'utf8')
    await mkdir(join(fixture.cwd, 'ignored'), { recursive: true })
    await writeFile(join(fixture.cwd, 'ignored', 'secret.txt'), 'secret\n', 'utf8')
    await mkdir(join(fixture.cwd, 'src'), { recursive: true })
    await writeFile(join(fixture.cwd, 'src', 'keep.ts'), 'export {}\n', 'utf8')

    const created = await fixture.service.create()
    const manifest = await fixture.service.read(created.id)
    assert.deepEqual(manifest.files.map((file) => file.path), ['src/keep.ts'])
    assert.deepEqual(manifest.excludes, ['.git', 'node_modules', '.harness', 'ignored'])

    // 改排除目录里的文件不会出现在 diff 里。
    await writeFile(join(fixture.cwd, 'node_modules', 'pkg', 'index.js'), 'y\n', 'utf8')
    await writeFile(join(fixture.cwd, 'ignored', 'secret.txt'), 'changed\n', 'utf8')
    const diff = await fixture.service.diff(created.id)
    assert.deepEqual([diff.added, diff.modified, diff.deleted], [[], [], []])
  } finally {
    await fixture.cleanup()
  }
})

test('4) 符号链接不跟随：跳过并记 reason=symlink，链接目标不被快照', async () => {
  const fixture = await boot({ approval: 'allow' })
  try {
    await mkdir(join(fixture.cwd, 'real'), { recursive: true })
    await writeFile(join(fixture.cwd, 'real', 'file.txt'), 'real\n', 'utf8')
    await makeDirectoryLink(join(fixture.cwd, 'real'), join(fixture.cwd, 'linked'))

    const created = await fixture.service.create()
    const manifest = await fixture.service.read(created.id)
    assert.deepEqual(manifest.files.map((file) => file.path), ['real/file.txt'])
    assert.deepEqual(manifest.skipped.map((entry) => entry.path), ['linked'])
    assert.equal(manifest.skipped[0]?.reason, 'symlink')
  } finally {
    await fixture.cleanup()
  }
})

test('5) 大小上限：单文件跳过并标记，总大小超限时 create 失败且不留半成品', async () => {
  const single = await boot({ approval: 'allow', maxFileBytes: 8 })
  try {
    await writeFile(join(single.cwd, 'small.txt'), 'ok\n', 'utf8')
    await writeFile(join(single.cwd, 'big.txt'), 'x'.repeat(20), 'utf8')
    const created = await single.service.create()
    const manifest = await single.service.read(created.id)
    assert.deepEqual(manifest.files.map((file) => file.path), ['small.txt'])
    assert.deepEqual(manifest.skipped, [{ path: 'big.txt', reason: 'too-large' }])
  } finally {
    await single.cleanup()
  }

  const total = await boot({ approval: 'allow', maxFileBytes: 100, maxTotalBytes: 5 })
  try {
    await writeFile(join(total.cwd, 'a.txt'), '0123456789', 'utf8')
    await assert.rejects(() => total.service.create(), /total size limit/)
    assert.deepEqual(await total.service.list(), [])
    const entries = await readdir(total.service.storeDir).catch(() => [])
    assert.deepEqual(entries, [])
  } finally {
    await total.cleanup()
  }
})

test('6) 审批拒绝：restore 抛错且不改任何文件', async () => {
  const fixture = await boot({ approval: 'deny' })
  try {
    await writeFile(join(fixture.cwd, 'a.txt'), 'one\n', 'utf8')
    const created = await fixture.service.create()
    await writeFile(join(fixture.cwd, 'a.txt'), 'changed\n', 'utf8')

    await assert.rejects(() => fixture.service.restore(created.id), /denied by approval/)
    assert.equal(await readFile(join(fixture.cwd, 'a.txt'), 'utf8'), 'changed\n')
    assert.equal(fixture.approval?.seen.length, 1)

    const viaTool = await fixture.run('workspace_snapshot_restore', { id: created.id })
    assert.equal(viaTool.isError, true)
    assert.match(viaTool.content, /denied by approval/)
    assert.equal(await readFile(join(fixture.cwd, 'a.txt'), 'utf8'), 'changed\n')
  } finally {
    await fixture.cleanup()
  }
})

test('7) 无审批通道：restore 失败关闭，不改文件', async () => {
  const fixture = await boot({ approval: 'none' })
  try {
    await writeFile(join(fixture.cwd, 'a.txt'), 'one\n', 'utf8')
    const created = await fixture.service.create()
    await writeFile(join(fixture.cwd, 'a.txt'), 'changed\n', 'utf8')

    await assert.rejects(() => fixture.service.restore(created.id), /no approval channel/)
    const viaTool = await fixture.run('workspace_snapshot_restore', { id: created.id })
    assert.equal(viaTool.isError, true)
    assert.match(viaTool.content, /no approval channel/)
    assert.equal(await readFile(join(fixture.cwd, 'a.txt'), 'utf8'), 'changed\n')
  } finally {
    await fixture.cleanup()
  }
})

test('8) 跨进程可读：新进程只凭 home/cwd 读 list 与 diff', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ws-snapshot-home-'))
  const cwd = await mkdtemp(join(tmpdir(), 'ws-snapshot-cwd-'))
  const ctx = new Context()
  try {
    const service = new WorkspaceSnapshotService(ctx, { home, cwd })
    await writeFile(join(cwd, 'a.txt'), 'one\n', 'utf8')
    const created = await service.create('cross process')
    await ctx.fiber.dispose()

    const repository = fileURLToPath(new URL('../../../../', import.meta.url))
    const script = fileURLToPath(new URL('./fixtures/list-snapshots.ts', import.meta.url))
    const child = await runNode(['--import', 'tsx', script, home, cwd], repository)
    assert.equal(child.code, 0, child.stderr)
    const parsed = JSON.parse(child.stdout) as {
      list: { id: string; label?: string; fileCount: number }[]
      diff: { added: string[]; modified: string[]; deleted: string[] }
    }
    assert.equal(parsed.list.length, 1)
    assert.equal(parsed.list[0]?.id, created.id)
    assert.equal(parsed.list[0]?.label, 'cross process')
    assert.deepEqual(parsed.diff, { id: created.id, root: cwd, added: [], modified: [], deleted: [], skipped: [] })
  } finally {
    await ctx.fiber.dispose().catch(() => {})
    await rm(home, { recursive: true, force: true })
    await rm(cwd, { recursive: true, force: true })
  }
})

test('9) id 校验、缺失快照与不同工作区根都报错', async () => {
  const fixture = await boot({ approval: 'allow' })
  try {
    await writeFile(join(fixture.cwd, 'a.txt'), 'one\n', 'utf8')
    const created = await fixture.service.create()

    await assert.rejects(() => fixture.service.diff('../escape'), /invalid workspace snapshot id/)
    await assert.rejects(() => fixture.service.restore('..'), /invalid workspace snapshot id/)
    await assert.rejects(() => fixture.service.diff('snap-missing'), /not found/)
    await assert.rejects(() => fixture.service.create(''), /label must be a non-empty string/)

    // 同一份存储、不同工作区根：拒绝 diff/restore，而不是把文件写到错误的根。
    const otherCwd = await mkdtemp(join(tmpdir(), 'ws-snapshot-other-'))
    const otherCtx = new Context()
    try {
      const other = new WorkspaceSnapshotService(otherCtx, { home: fixture.home, cwd: otherCwd })
      await assert.rejects(() => other.diff(created.id), /belongs to/)
    } finally {
      await otherCtx.fiber.dispose()
      await rm(otherCwd, { recursive: true, force: true })
    }
  } finally {
    await fixture.cleanup()
  }
})

test('10) 工具渲染：create/list/diff/restore 的文本骨架', async () => {
  const fixture = await boot({ approval: 'allow' })
  try {
    await writeFile(join(fixture.cwd, 'a.txt'), 'one\n', 'utf8')
    const created = await fixture.run('workspace_snapshot_create', { label: 'L' })
    assert.equal(created.isError, false)
    assert.match(created.content, /^snapshot snap-\d+-[0-9a-f]{6}  \d{4}-\d{2}-\d{2}T/)
    assert.match(created.content, /files=1 bytes=4 skipped=0 {2}label="L"$/)
    const id = /^snapshot (snap-[^ ]+)/.exec(created.content)?.[1]
    assert.ok(id)

    const listed = await fixture.run('workspace_snapshot_list', {})
    assert.equal(listed.isError, false)
    assert.match(listed.content, new RegExp(`^snapshot ${id} `))

    await writeFile(join(fixture.cwd, 'a.txt'), 'changed\n', 'utf8')
    await writeFile(join(fixture.cwd, 'new.txt'), 'new\n', 'utf8')
    const diff = await fixture.run('workspace_snapshot_diff', { id })
    assert.equal(diff.isError, false)
    assert.match(diff.content, new RegExp(`^snapshot ${id}  added=1 modified=1 deleted=0$`, 'm'))
    assert.match(diff.content, /^\+ new\.txt$/m)
    assert.match(diff.content, /^~ a\.txt$/m)

    const restored = await fixture.run('workspace_snapshot_restore', { id })
    assert.equal(restored.isError, false)
    assert.match(restored.content, new RegExp(`^restore ${id}  changed=1 restored=0 unchanged=0 kept=1 deleted=0$`, 'm'))
    assert.match(restored.content, /^changed: a\.txt$/m)
    assert.match(restored.content, /^kept: new\.txt$/m)
    assert.equal(await readFile(join(fixture.cwd, 'a.txt'), 'utf8'), 'one\n')
  } finally {
    await fixture.cleanup()
  }
})

test('11) 坏 manifest 与缺失 blob：拒绝而不是按坏数据写文件', async () => {
  const fixture = await boot({ approval: 'allow' })
  try {
    await writeFile(join(fixture.cwd, 'a.txt'), 'one\n', 'utf8')
    const created = await fixture.service.create()
    const manifestPath = join(fixture.service.storeDir, created.id, 'manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as {
      files: { path: string; sha256: string }[]
    }
    const sha256 = manifest.files[0]?.sha256
    assert.ok(sha256)

    // 被改坏的 manifest 里出现路径穿越：读就拒绝，绝不按它写文件。
    manifest.files[0]!.path = '../escape.txt'
    await writeFile(manifestPath, JSON.stringify(manifest), 'utf8')
    await assert.rejects(() => fixture.service.diff(created.id), /relative POSIX path/)

    // 还原 manifest、删掉 blob：restore 在写任何文件之前失败。
    manifest.files[0]!.path = 'a.txt'
    await writeFile(manifestPath, JSON.stringify(manifest), 'utf8')
    await rm(join(fixture.service.storeDir, created.id, 'blobs', sha256))
    await writeFile(join(fixture.cwd, 'a.txt'), 'changed\n', 'utf8')
    await assert.rejects(() => fixture.service.restore(created.id), /blob .* is missing/)
    assert.equal(await readFile(join(fixture.cwd, 'a.txt'), 'utf8'), 'changed\n')
  } finally {
    await fixture.cleanup()
  }
})
