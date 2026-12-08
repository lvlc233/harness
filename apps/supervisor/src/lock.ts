/**
 * supervisor 的单实例 pid 锁：一个 home 只有一个 supervisor。
 *
 * 锁文件里是持有进程 pid；持有者还活着就拒绝（同进程第二个也不行），已经退出
 * 才接管。锁与 home 写租约是两层：这一层只管 supervisor 进程本身。
 *
 * @module @new-harness/supervisor/lock
 */

import { mkdir, readFile, unlink } from 'node:fs/promises'
import { writeFileAtomic } from '@new-harness/atomic-write'
import { SupervisorError, lockFile, supervisorDir } from './state.ts'

/** 一把已持有的 supervisor 锁。 */
export interface SupervisorLock {
  /** 持有者 pid。 */
  readonly pid: number
  /** 释放锁。 */
  release(): Promise<void>
}

/**
 * 判断进程是否还活着。
 * @param pid - 进程 id。
 * @returns 存活时为 true。
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * 取得一个 home 的 supervisor 单实例锁。
 * @param home - harness home。
 * @returns 已持有的锁。
 */
export async function acquireSupervisorLock(home: string): Promise<SupervisorLock> {
  const file = lockFile(home)
  await mkdir(supervisorDir(home), { recursive: true })
  const existing = await readFile(file, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  })
  if (existing !== undefined) {
    const pid = Number(existing.trim())
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new SupervisorError('state-invalid', `supervisor lock ${file} is corrupt`)
    }
    if (alive(pid)) {
      throw new SupervisorError('supervisor-locked', `supervisor is already running for this home (pid ${pid})`)
    }
  }
  await writeFileAtomic(file, `${process.pid}\n`, { permissions: 0o644 })
  let released = false
  return {
    pid: process.pid,
    release: async () => {
      if (released) return
      released = true
      await unlink(file).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      })
    },
  }
}
