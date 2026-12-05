/**
 * 测试用子进程：并发更新同一会话 header 的不同字段，验证跨进程锁。
 * 用法：`meta-child <home> <sessionId> <provider|model> <value>`。
 */

import { writeSessionMeta } from '../src/index.ts'

const [home, sessionId, field, value] = process.argv.slice(2)
if (home === undefined || sessionId === undefined || field === undefined || value === undefined) {
  process.exit(2)
}
if (field !== 'provider' && field !== 'model') process.exit(2)
await writeSessionMeta(home, sessionId, field === 'provider' ? { provider: value } : { model: value })
