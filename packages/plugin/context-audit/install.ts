import { cp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { executeInstall, planInstall } from '@new-harness/plugin'

const target = process.argv[2]
if (!target || process.argv.length !== 3) {
  throw new Error('Usage: node --import tsx packages/plugin/context-audit/install.ts <profile-data-home>')
}
const home = resolve(target)
const source = fileURLToPath(new URL('.', import.meta.url))
const plan = await planInstall(home, join(source, 'host'), { upsert: true })
await executeInstall(home, plan)
await cp(join(source, 'ui'), join(home, 'ui-plugins', plan.artifact.name), { recursive: true })
process.stdout.write(`${plan.artifact.name} in ${home}: host ${plan.action}, UI copied\n`)
