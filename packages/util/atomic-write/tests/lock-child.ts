/**
 * 测试用子进程：真实跨进程锁竞争/超时。由 `lock.spec.ts` 通过 tsx 启动。
 *
 * 用法：
 * - `counter <lockPath> <counterPath> <holdMs>`：持锁读-改-写计数器，成功 exit 0；
 * - `timeout <lockPath> <waitMs>`：尝试在已经持锁的文件上取锁，超时打印
 *   `TIMEOUT:<message>` 并 exit 3。
 */

import { readFile, writeFile } from 'node:fs/promises'
import { withFileLock } from '../src/index.ts'

const [scenario, lockPath, second, third] = process.argv.slice(2)

if (scenario === 'counter') {
  if (lockPath === undefined || second === undefined || third === undefined) process.exit(2)
  await withFileLock(lockPath, { waitMs: 10_000 }, async () => {
    const value = Number((await readFile(second, 'utf8').catch(() => '0')).trim() || '0')
    await new Promise((resolve) => setTimeout(resolve, Number(third)))
    await writeFile(second, String(value + 1), 'utf8')
  })
  process.exit(0)
}

if (scenario === 'timeout') {
  if (lockPath === undefined || second === undefined) process.exit(2)
  try {
    await withFileLock(lockPath, { waitMs: Number(second) }, async () => {})
    process.exit(0)
  } catch (error) {
    process.stdout.write(`TIMEOUT:${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(3)
  }
}

process.exit(2)
