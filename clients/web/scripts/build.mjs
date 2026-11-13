import { mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// esbuild removes temporary files after transforming. On some Windows hosts the
// system temp directory is locked down, so keep the compiler's scratch space
// inside the project's ignored cache directory instead.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const cache = resolve(root, 'node_modules', '.cache', 'harness-build')
mkdirSync(cache, { recursive: true })

const vite = resolve(root, 'node_modules', 'vite', 'bin', 'vite.js')
const result = spawnSync(process.execPath, [vite, 'build'], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, TEMP: cache, TMP: cache, TMPDIR: cache },
})

process.exit(result.status ?? 1)
