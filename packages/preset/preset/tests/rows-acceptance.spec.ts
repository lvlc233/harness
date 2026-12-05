import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHarness } from '@new-harness/base'
import { getPreset, writePreset } from '@new-harness/preset'
import { loadProfile } from '@new-harness/profile'

type Harness = Awaited<ReturnType<typeof createHarness>>
type HarnessOptions = NonNullable<Parameters<typeof createHarness>[0]>

// 这些开关只关掉与“行是否挂载”无关的外部副作用，保持工具面本身可观察。
const QUIET = {
  sandbox: false,
  skills: false,
  mcp: false,
  lsp: false,
  plugins: false,
  instructions: false,
  environment: false,
  telemetry: false,
} as const

const FULL_TEXT = `---
description: Full mode
---
You are the full mode.`

// 契约原文：web 删行，browser 用整行 config 关闭；不额外关闭 tool-browser。
const DOCUMENTED_LIMITED_TEXT = `---
description: Limited mode
rows:
  - id: web
    disabled: true
  - id: browser
    config:
      enabled: false
---
You are the limited mode.`

// 可工作的 limited：额外关闭 tool-browser，避免 browser provider 先被摘掉后
// tool-browser 行仍去挂载而抛错（见验收报告）。
const LIMITED_TEXT = `---
description: Limited mode
rows:
  - id: web
    disabled: true
  - id: browser
    config:
      enabled: false
  - id: tool-browser
    disabled: true
---
You are the limited mode.`

const REENABLE_TEXT = `---
description: Re-enable web and session tools
rows:
  - id: web
    disabled: false
  - id: session-tools
    disabled: false
---
Web and session tools are enabled by the mode.`

const NARROW_TEXT = `---
description: No web
rows:
  - id: web
    disabled: true
---
No web.`

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-preset-rows-'))
  try {
    await run(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

function openHarness(home: string, options: Partial<HarnessOptions> = {}): Promise<Harness> {
  return createHarness({ home, cwd: home, ...QUIET, ...options })
}

function toolNames(harness: Harness): string[] {
  const ctx = harness.ctx as unknown as { tools: { schemas(): Array<{ name: string }> } }
  return ctx.tools.schemas().map((schema) => schema.name)
}

async function writeProfileFile(base: string, name: string, compose: unknown[]): Promise<string> {
  const dir = join(base, 'profiles', name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'profile.json'), JSON.stringify({ name, compose }), 'utf8')
  return dir
}

test('rows acceptance: full mode exposes the web row tools', async () => {
  await withHome(async (home) => {
    await writePreset(home, 'full', FULL_TEXT)
    const harness = await openHarness(home, { preset: 'full' })
    try {
      const names = toolNames(harness)
      assert.ok(names.includes('fetch_url'), `full mode tool surface is missing fetch_url: ${names.join(', ')}`)
      assert.deepEqual(harness.composeWarnings, [])
    } finally {
      await harness.dispose()
    }
  })
})

test('rows acceptance: documented limited mode composes and removes fetch_url', async () => {
  await withHome(async (home) => {
    await writePreset(home, 'limited', DOCUMENTED_LIMITED_TEXT)

    let harness: Harness | undefined
    try {
      harness = await openHarness(home, { preset: 'limited' })
    } catch (error) {
      assert.fail(`limited mode failed to compose: ${(error as Error).message}`)
    }
    if (!harness) assert.fail('limited harness was not created')

    try {
      assert.equal(toolNames(harness).includes('fetch_url'), false, 'limited mode still exposes fetch_url')
      assert.deepEqual(harness.composeWarnings, [])
    } finally {
      await harness.dispose()
    }
  })
})

test('rows acceptance: preset disabled:false re-enables rows a profile compose deleted', async () => {
  await withHome(async (home) => {
    const dir = await writeProfileFile(home, 'p1', [
      { id: 'web', disabled: true },
      { id: 'session-tools', disabled: true },
    ])
    await writePreset(dir, 'reenable', REENABLE_TEXT)
    const profile = await loadProfile(home, 'p1')

    const harness = await createHarness({
      home: dir,
      cwd: dir,
      profile,
      preset: 'reenable',
      ...QUIET,
    })
    try {
      const names = toolNames(harness)
      assert.ok(names.includes('fetch_url'), `preset did not re-enable web: ${names.join(', ')}`)
      assert.ok(names.includes('session_search'), `preset did not re-enable session-tools: ${names.join(', ')}`)
      assert.deepEqual(harness.composeWarnings, [])
    } finally {
      await harness.dispose()
    }
  })
})

test('rows acceptance: a preset disabling a row wins over the profile enabling it', async () => {
  await withHome(async (home) => {
    const dir = await writeProfileFile(home, 'p1', [{ id: 'web', disabled: false }])
    await writePreset(dir, 'narrow', NARROW_TEXT)
    const profile = await loadProfile(home, 'p1')

    const harness = await createHarness({
      home: dir,
      cwd: dir,
      profile,
      preset: 'narrow',
      ...QUIET,
    })
    try {
      const names = toolNames(harness)
      assert.equal(names.includes('fetch_url'), false, 'preset did not win over the profile for the web row')
      assert.ok(names.includes('session_search'), `narrow preset removed an unrelated row: ${names.join(', ')}`)
      assert.deepEqual(harness.composeWarnings, [])
    } finally {
      await harness.dispose()
    }
  })
})

test('rows acceptance: an unknown preset row id becomes a compose warning', async () => {
  await withHome(async (home) => {
    await writePreset(
      home,
      'unknown-row',
      `---
description: Unknown row
rows:
  - id: not-a-real-row
    disabled: true
---
Unknown row.`,
    )

    const harness = await openHarness(home, { preset: 'unknown-row' })
    try {
      assert.ok(
        harness.composeWarnings.some(
          (warning) => warning.includes('unknown row') && warning.includes('not-a-real-row'),
        ),
        `expected an unknown-row warning, got: ${JSON.stringify(harness.composeWarnings)}`,
      )
      assert.ok(toolNames(harness).includes('fetch_url'), 'an unknown row id must not remove an existing row')
    } finally {
      await harness.dispose()
    }
  })
})

test('rows acceptance: malformed rows fail preset load with a field path', async () => {
  await withHome(async (home) => {
    await mkdir(join(home, 'presets'), { recursive: true })
    const cases: Array<{ name: string; text: string; message: RegExp }> = [
      {
        name: 'bad-empty-id',
        text: `---
description: Bad
rows:
  - id: ""
    disabled: true
---
Bad.`,
        message: /rows\[0\]\.id/,
      },
      {
        name: 'bad-config',
        text: `---
description: Bad
rows:
  - id: web
    config: []
---
Bad.`,
        message: /rows\[0\]\.config/,
      },
      {
        name: 'bad-rows-shape',
        text: `---
description: Bad
rows: {}
---
Bad.`,
        message: /field "rows" must be an array/,
      },
      {
        name: 'bad-row-scalar',
        text: `---
description: Bad
rows:
  - 3
---
Bad.`,
        message: /rows\[0\]/,
      },
      {
        name: 'bad-row-empty',
        text: `---
description: Bad
rows:
  - id: web
---
Bad.`,
        message: /rows\[0\]/,
      },
      {
        name: 'bad-row-field',
        text: `---
description: Bad
rows:
  - id: web
    enabled: false
---
Bad.`,
        message: /unknown field "enabled"/,
      },
    ]

    for (const entry of cases) {
      await writeFile(join(home, 'presets', `${entry.name}.md`), entry.text, 'utf8')
      await assert.rejects(
        getPreset(home, entry.name),
        entry.message,
        `case "${entry.name}" did not fail with the expected field path`,
      )
    }
  })
})

test('rows acceptance: resume rebuilds the preset row surface from the session header', async () => {
  await withHome(async (home) => {
    await writePreset(home, 'limited', LIMITED_TEXT)

    const first = await openHarness(home, { preset: 'limited' })
    let sessionId: string
    try {
      const names = toolNames(first)
      assert.equal(names.includes('fetch_url'), false, 'limited mode should not expose fetch_url')
      assert.equal(names.some((name) => name.startsWith('browser_')), false, 'limited mode should not expose browser tools')
      sessionId = first.sessionId
    } finally {
      await first.dispose()
    }

    const resumed = await openHarness(home, { sessionId })
    try {
      const names = toolNames(resumed)
      assert.equal(names.includes('fetch_url'), false, 'resume lost the limited web row override')
      assert.equal(names.some((name) => name.startsWith('browser_')), false, 'resume lost the limited browser row override')
      assert.deepEqual(resumed.composeWarnings, [])
    } finally {
      await resumed.dispose()
    }
  })
})

test('rows acceptance: resume after editing the preset file uses the new rows', async () => {
  await withHome(async (home) => {
    await writePreset(home, 'limited', LIMITED_TEXT)

    const first = await openHarness(home, { preset: 'limited' })
    let sessionId: string
    try {
      sessionId = first.sessionId
      assert.equal(toolNames(first).includes('fetch_url'), false)
    } finally {
      await first.dispose()
    }

    await writePreset(
      home,
      'limited',
      `---
description: Limited mode, web enabled again
rows:
  - id: browser
    config:
      enabled: false
  - id: tool-browser
    disabled: true
---
Edited limited mode.`,
    )

    const resumed = await openHarness(home, { sessionId })
    try {
      const names = toolNames(resumed)
      assert.ok(names.includes('fetch_url'), `resume did not re-read the edited preset file: ${names.join(', ')}`)
      assert.equal(names.some((name) => name.startsWith('browser_')), false, 'edited preset still hides browser tools')
      assert.deepEqual(resumed.composeWarnings, [])
    } finally {
      await resumed.dispose()
    }
  })
})
