import { mkdirSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// esbuild removes temporary files after transforming. On some Windows hosts the
// system temp directory is locked down, so keep the compiler's scratch space
// inside the project's ignored cache directory instead.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cache = resolve(root, 'node_modules', '.cache', 'harness-build')
mkdirSync(cache, { recursive: true })

// vite 在 workspace 里被提升到仓库根 node_modules，不能按本地路径拼；
// 它的 exports 又不暴露 bin/vite.js，所以从 package.json 的 bin 字段取。
const require = createRequire(import.meta.url)
const viteManifest = JSON.parse(readFileSync(require.resolve('vite/package.json'), 'utf8'))
const vite = resolve(dirname(require.resolve('vite/package.json')), viteManifest.bin.vite)
const result = spawnSync(process.execPath, [vite, 'build'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, TEMP: cache, TMP: cache, TMPDIR: cache },
})

process.exit(result.status ?? 1)
