/**
 * 最小前端产物夹具。
 *
 * `npm test` 不构建 `apps/client`，测试也不能依赖仓库里恰好有 `dist/`；每个
 * 需要起 Web host 的测试文件在模块顶层把 `HARNESS_DIST` 指到这里。
 */
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 建一个带入口、脚本、样式与图标的产物目录。
 * @returns 产物目录的绝对路径。
 */
export async function makeDistFixture(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'harness-web-dist-'))
  await mkdir(join(dir, 'assets'), { recursive: true })
  await writeFile(
    join(dir, 'index.html'),
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"></head>'
      + '<body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>\n',
    'utf8',
  )
  await writeFile(join(dir, 'assets', 'app.js'), 'console.log("fixture")\n', 'utf8')
  await writeFile(join(dir, 'assets', 'app.css'), ':root{}\n', 'utf8')
  await writeFile(join(dir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n', 'utf8')
  return dir
}
