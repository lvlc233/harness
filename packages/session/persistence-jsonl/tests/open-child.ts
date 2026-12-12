/**
 * 测试用子进程：在另一个进程里打开同一个会话，验证写权是生命周期租约。
 * 用法：`open-child <home> <sessionId>`。
 *
 * 成功时在 stdout 打印 `events=<n>` 并以 0 退出；被拒绝时打印 `conflict` 并以 1
 * 退出；其它失败以 2 退出。
 */

import { Context } from 'cordis'
import RecordStore from '@new-harness/record'
import SessionPersistence, { SessionWriteConflictError } from '../src/index.ts'

const [home, sessionId] = process.argv.slice(2)
if (home === undefined || sessionId === undefined) process.exit(2)

const ctx = new Context()
await ctx.use(RecordStore)
const persistence = new SessionPersistence(ctx, { home })
try {
  const opened = await persistence.open(sessionId, { mustExist: true })
  process.stdout.write(`events=${opened.record.events().length}\n`)
  await ctx.fiber.dispose()
  process.exit(0)
} catch (error) {
  if (error instanceof SessionWriteConflictError) {
    process.stdout.write('conflict\n')
    process.exit(1)
  }
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(2)
}
