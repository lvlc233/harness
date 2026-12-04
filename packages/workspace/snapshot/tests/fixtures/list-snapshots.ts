/**
 * 跨进程读取快照的夹具：新进程里只凭 home 与 cwd 读列表与第一条的 diff。
 *
 * 用法：`node --import tsx tests/fixtures/list-snapshots.ts <home> <cwd>`；
 * 结果以 JSON 写到 stdout。
 */

import { Context } from 'cordis'
import { WorkspaceSnapshotService } from '../../src/index.ts'

const [home, cwd] = process.argv.slice(2)
if (home === undefined || cwd === undefined) {
  throw new Error('usage: list-snapshots <home> <cwd>')
}
const ctx = new Context()
const service = new WorkspaceSnapshotService(ctx, { home, cwd })
const list = await service.list()
const first = list[0]
const diff = first === undefined ? undefined : await service.diff(first.id)
process.stdout.write(JSON.stringify({ list, diff }))
await ctx.fiber.dispose()
