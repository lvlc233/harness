import { join, resolve } from 'node:path'
import { startSupervisor } from '../apps/supervisor/src/supervisor.ts'
import { startWebHost } from '../apps/web/src/server.ts'

const repo = resolve('.')
// 开发数据根：.local/studio（.gitignore 排除）。不放 tmp——tmp 是过程产物目录，
// 会话与 release 不能跟它一起被清掉。
const root = join(repo, '.local', 'studio')
const home = join(root, 'home')
const releaseRoot = join(root, 'releases')

const supervisor = await startSupervisor({
  home,
  releaseRoot,
  repo,
  hostdPort: 4175,
  candidatePort: 4176,
  previewPort: 4177,
  controlPort: 4178,
  bootTimeoutMs: 60_000,
})
console.log('hostd', supervisor.hostdUrl)
console.log('control', supervisor.controlUrl)
const web = await startWebHost({ port: 4173, home, cwd: home })
console.log('studio', web.url)
console.log('READY')
setInterval(() => undefined, 1 << 30)



