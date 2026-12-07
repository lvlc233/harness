/**
 * Atelier 边界检查：新前端/新宿主/能力运行时不得引用旧产品。
 *
 * 只做当前可执行事实检查：旧 client-ui 包、旧 app、旧 {mode,ui} 语义。
 * 复制行为的相似度检查不在这个脚本里做；它只拦命名与 import。
 */
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'

const ROOTS = ['apps/atelier', 'apps/atelier-host', 'packages/capability']
const FORBIDDEN = [
  /@new-harness\/client-ui-/,
  /apps\/studio/,
  /apps\/client/,
  /apps\/web/,
  /routeModeIntent/,
  /ModeRouteResult/,
  /ModeRouteUi/,
  /\/api\/session\/route/,
]
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.json', '.md'])

/** 递归文件。 */
async function* files(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      yield* files(path)
    } else if (EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf('.')))) {
      yield path
    }
  }
}

const failures: string[] = []
for (const root of ROOTS) {
  for await (const file of files(root)) {
    const text = await readFile(file, 'utf8')
    for (const pattern of FORBIDDEN) {
      if (!pattern.test(text)) continue
      // server.ts 的注释里允许提到旧 app；真正 import/调用才算。
      const lines = text.split('\n')
      for (const [index, line] of lines.entries()) {
        if (pattern.test(line) && !line.trimStart().startsWith('*') && !line.trimStart().startsWith('//')) {
          failures.push(`${relative(process.cwd(), file)}:${index + 1}: ${line.trim()}`)
        }
      }
    }
  }
}
if (failures.length > 0) {
  console.error('atelier boundary check failed:')
  for (const failure of failures) console.error(`  ${failure}`)
  process.exit(1)
}
console.log('atelier boundary check: ok')
