/**
 * 模式级能力行覆盖的组装契约：preset rows 在 profile compose 之后生效，
 * 未知/重复行有诊断，坏 rows 报错，恢复会话按会话头的 preset 重建同一能力面。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadProfile } from '@new-harness/profile'
import type { ResolvedProfile } from '@new-harness/profile'
import type { ProviderFactory } from '@new-harness/llm'
import { createHarness } from '../src/index.ts'

/** 每次调用固定回一段文本的 provider。 */
const say = (text: string): ProviderFactory => () => ({
  async *stream() {
    yield { type: 'text-delta', text }
    yield { type: 'done', finishReason: 'stop' }
  },
})

/**
 * 建一个临时 cwd/home，并可写入若干模式文件。
 * @param presets - 模式名到文件正文。
 * @returns 目录与默认 profile。
 */
async function dirs(presets: Readonly<Record<string, string>> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'harness-preset-rows-cwd-'))
  const home = await mkdtemp(join(tmpdir(), 'harness-preset-rows-home-'))
  if (Object.keys(presets).length > 0) {
    await mkdir(join(home, 'presets'), { recursive: true })
    for (const [name, content] of Object.entries(presets)) {
      await writeFile(join(home, 'presets', `${name}.md`), content, 'utf8')
    }
  }
  return { cwd, home, profile: await loadProfile(home) }
}

/**
 * 复制默认 profile 并覆盖字段。
 * @param base - 默认 profile。
 * @param patch - 覆盖字段。
 * @returns 新 profile。
 */
function withProfile(base: ResolvedProfile, patch: Partial<ResolvedProfile>): ResolvedProfile {
  return { ...base, ...patch }
}

/**
 * 只装 core + tools 的 profile：测试关注模式行覆盖，不把 host/team 等无关
 * 能力面卷进来（也避开并行任务正在改的 workflow 行）。
 * @param base - 默认 profile。
 * @param patch - 额外覆盖。
 * @returns profile。
 */
function toolsOnly(base: ResolvedProfile, patch: Partial<ResolvedProfile> = {}): ResolvedProfile {
  return withProfile(base, {
    bundles: ['@new-harness/bundle-core', '@new-harness/bundle-tools'],
    ...patch,
  })
}

/**
 * 读工具名。
 * @param harness - 已组装的 harness。
 * @returns 工具名列表。
 */
function toolNames(harness: Awaited<ReturnType<typeof createHarness>>): string[] {
  return harness.ctx.tools.schemas().map((schema) => schema.name)
}

test('1) 两个模式工具面不同：默认有 fetch_url，受限模式 rows 禁用 web 后没有', async () => {
  const { cwd, home, profile } = await dirs({
    limited: `---
description: no web
rows:
  - id: web
    disabled: true
---
You cannot use the web.
`,
  })
  const baseline = await createHarness({ cwd, home, llmFactory: say('ok'), profile: toolsOnly(profile) })
  try {
    assert.ok(toolNames(baseline).includes('fetch_url'))
  } finally {
    await baseline.dispose()
  }
  const limited = await createHarness({ cwd, home, llmFactory: say('ok'), preset: 'limited', profile: toolsOnly(profile) })
  try {
    const names = toolNames(limited)
    assert.ok(!names.includes('fetch_url'), `受限模式不应有 fetch_url: ${names.join(',')}`)
    assert.ok(names.includes('read_file'))
    assert.deepEqual(limited.composeWarnings, [])
  } finally {
    await limited.dispose()
  }
})

test('2) profile compose 先、preset rows 后：同 id config 由模式最后覆盖', async () => {
  const { cwd, home, profile } = await dirs({
    'skills-on': `---
rows:
  - id: session-tools
    config:
      enabled: true
---
Skills mode.
`,
    'skills-off': `---
rows:
  - id: session-tools
    config:
      enabled: false
---
No skills.
`,
  })
  const on = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    preset: 'skills-on',
    profile: toolsOnly(profile, { compose: [{ id: 'skills', config: { enabled: false } }] }),
  })
  try {
    assert.ok(toolNames(on).includes('session_list'), 'preset rows 应覆盖 profile 的 session-tools.enabled=false')
  } finally {
    await on.dispose()
  }
  const off = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    preset: 'skills-off',
    profile: toolsOnly(profile, { compose: [{ id: 'skills', config: { enabled: true } }] }),
  })
  try {
    assert.ok(!toolNames(off).includes('session_list'), 'preset rows 应覆盖 profile 的 session-tools.enabled=true')
  } finally {
    await off.dispose()
  }
})

test('2b) 模式 rows 的 disabled:false 能覆盖 profile 的 disabled:true', async () => {
  const { cwd, home, profile } = await dirs({
    'web-back': `---
rows:
  - id: web
    disabled: false
---
Web is back.
`,
  })
  const harness = await createHarness({
    cwd,
    home,
    llmFactory: say('ok'),
    preset: 'web-back',
    profile: toolsOnly(profile, { compose: [{ id: 'web', disabled: true }] }),
  })
  try {
    assert.ok(toolNames(harness).includes('fetch_url'), '模式 disabled:false 应重新启用 profile 删掉的 web 行')
  } finally {
    await harness.dispose()
  }
})

test('3) 未知 row 与重复 row 都有 compose 诊断，不静默吞', async () => {
  const { cwd, home, profile } = await dirs({
    duplicate: `---
rows:
  - id: web
    disabled: true
  - id: web
    disabled: true
  - id: no-such-row
    disabled: true
---
Duplicate rows.
`,
  })
  const harness = await createHarness({ cwd, home, llmFactory: say('ok'), preset: 'duplicate', profile: toolsOnly(profile) })
  try {
    assert.ok(harness.composeWarnings.some((warning) => warning.includes('unknown row "no-such-row"')))
    assert.ok(harness.composeWarnings.some((warning) => warning.includes('duplicate row "web"')))
    assert.ok(!toolNames(harness).includes('fetch_url'))
  } finally {
    await harness.dispose()
  }
})

test('4) 坏 rows 的 config 在模式解析期报错', async () => {
  const { cwd, home, profile } = await dirs({
    broken: `---
rows:
  - id: web
    config: nope
---
Broken rows.
`,
  })
  await assert.rejects(
    () => createHarness({ cwd, home, llmFactory: say('ok'), preset: 'broken', profile: toolsOnly(profile) }),
    /rows\[0\]\.config.*mapping/,
  )
})

test('5) resume 按会话头的 preset 重建同一能力面', async () => {
  const { cwd, home, profile } = await dirs({
    limited: `---
rows:
  - id: web
    disabled: true
---
Limited mode.
`,
  })
  const first = await createHarness({ cwd, home, llmFactory: say('ok'), preset: 'limited', profile: toolsOnly(profile) })
  let sessionId: string
  try {
    assert.ok(!toolNames(first).includes('fetch_url'))
    first.agent.send({ content: 'hello' })
    await first.agent.whenIdle()
    sessionId = first.sessionId
  } finally {
    await first.dispose()
  }
  const resumed = await createHarness({ cwd, home, llmFactory: say('ok'), sessionId, profile: toolsOnly(profile) })
  try {
    assert.ok(!toolNames(resumed).includes('fetch_url'), '恢复后能力面应与首次创建一致')
  } finally {
    await resumed.dispose()
  }
})
