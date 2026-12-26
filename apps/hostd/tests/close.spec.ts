import assert from 'node:assert/strict'
import { access, mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startHostd } from '../src/hostd.ts'

test('能力锁释放失败时仍撤销发现信息并释放会话和 home 的写权', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'hostd-close-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const start = () => startHostd({ home, cwd: home, port: 0 })
  const host = await start()
  const lock = join(home, 'records', 'capabilities.lock')
  const discovery = join(home, 'records', 'daemon.json')
  const writer = join(home, 'sessions', `${host.sessionId}.jsonl.lease`)
  const lease = join(home, 'home.lock')
  await unlink(lock)
  await assert.rejects(host.close(), { code: 'ENOENT', path: lock })
  for (const file of [discovery, writer, lease]) {
    await assert.rejects(access(file), { code: 'ENOENT' }, file)
  }
  const restarted = await start()
  await restarted.close()
})
