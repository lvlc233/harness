import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

test('发布目录中的 hostd 从能力包加载内置笔记', async (t) => {
  // 发布包把宿主放在 hostd/src/apps 下，能力包由 node_modules 解析，宿主源码旁没有 packages。
  const tmp = fileURLToPath(new URL('../../../tmp/', import.meta.url))
  await mkdir(tmp, { recursive: true })
  const root = await mkdtemp(join(tmp, 'hostd-bundled-'))
  t.after(() => rm(root, { recursive: true }))
  const src = join(root, 'hostd', 'src', 'apps', 'hostd', 'src')
  await cp(new URL('../src/', import.meta.url), src, { recursive: true })
  const { startHostd }: typeof import('../src/hostd.ts') = await import(pathToFileURL(join(src, 'hostd.ts')).href)
  const host = await startHostd({ home: join(root, 'home'), cwd: root, port: 0 })
  try {
    const response = await fetch(host.url + '/api/capability/state')
    assert.equal(response.status, 200)
    const { catalog } = await response.json() as { catalog: { id: string }[] }
    assert.ok(catalog.some((entry) => entry.id === 'harness.notes'))
  } finally {
    await host.close()
  }
})
