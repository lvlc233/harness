import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHarness } from '@new-harness/base'
import { runWorkflowScript } from '@new-harness/workflow'

type Harness = Awaited<ReturnType<typeof createHarness>>

type AgentRecord = {
  index: number
  prompt: string
  label?: string
  provider?: string
  result?: unknown
  error?: string
  startedAt: number
  endedAt?: number
}

type Outcome = {
  ok: boolean
  result?: unknown
  error?: string
  errorKind?: string
  agents: AgentRecord[]
  phases: Array<{ name: string; at: number }>
  logs: Array<{ message: string; at: number }>
  durationMs: number
}

type ToolResult = { callId?: string; name?: string; content: string; isError?: boolean }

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

function run(
  script: string,
  hooks: unknown,
  options: { timeoutMs?: number; maxScriptLength?: number } = {},
): Promise<Outcome> {
  return runWorkflowScript(script, hooks as never, options) as unknown as Promise<Outcome>
}

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`test deadline of ${timeoutMs}ms exceeded`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

function assertOk(outcome: Outcome): void {
  if (!outcome.ok) {
    assert.fail(`expected an ok workflow outcome, got: ${JSON.stringify(outcome)}`)
  }
}

function assertFailed(outcome: Outcome): void {
  assert.equal(outcome.ok, false, `expected a failed workflow outcome, got: ${JSON.stringify(outcome)}`)
}

function abortableGate(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  return Promise.race([
    gate,
    new Promise<never>((_resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('aborted'))
        return
      }
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  ])
}

async function withHome(runCase: (home: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-workflow-acceptance-'))
  try {
    await runCase(home)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

async function executeWorkflow(harness: Harness, script: string): Promise<ToolResult> {
  const ctx = harness.ctx as unknown as {
    tools: {
      execute(calls: unknown[], context: unknown): Promise<{ results: ToolResult[] }>
    }
  }
  const execution = await ctx.tools.execute(
    [{ callId: 'acceptance-call', name: 'workflow', arguments: JSON.stringify({ script }) }],
    { agent: (harness.agent as unknown as { agent: unknown }).agent },
  )
  const result = execution.results[0]
  assert.ok(result, 'workflow tool returned no result')
  return result
}

function installSubagentSpy(harness: Harness): () => number {
  const ctx = harness.ctx as unknown as { get(name: string): { startActivation?: unknown } | undefined }
  const subagents = ctx.get('subagents')
  assert.ok(subagents, 'the harness has no subagents service')
  let starts = 0
  subagents.startActivation = () => {
    starts += 1
    throw new Error('subagent start is not allowed in this test')
  }
  return () => starts
}

// ---------------------------------------------------------------- 纯引擎

test('workflow acceptance: agent() resolves to the hook text and records the call', async () => {
  const outcome = await run("return await agent('hello')", {
    async runAgent(prompt: string) {
      return `reply:${prompt}`
    },
  })

  assertOk(outcome)
  assert.equal(outcome.result, 'reply:hello')
  assert.equal(outcome.agents.length, 1)
  assert.equal(outcome.agents[0]?.prompt, 'hello')
  assert.equal(outcome.agents[0]?.result, 'reply:hello')
  assert.equal(typeof outcome.durationMs, 'number')
})

test('workflow acceptance: parallel starts thunks concurrently and keeps input order', async () => {
  let releaseGate: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  let active = 0
  let maxActive = 0
  let starts = 0

  const outcome = await run(
    "const out = await parallel([() => agent('a'), () => agent('b')]); return out",
    {
      async runAgent(prompt: string, _options: unknown, signal: AbortSignal) {
        active += 1
        starts += 1
        maxActive = Math.max(maxActive, active)
        if (starts === 2) releaseGate()
        try {
          await abortableGate(gate, signal)
        } finally {
          active -= 1
        }
        return prompt
      },
    },
    { timeoutMs: 2000 },
  )

  assertOk(outcome)
  assert.deepEqual(outcome.result, ['a', 'b'], 'parallel must preserve input order')
  assert.equal(maxActive, 2, 'parallel ran the thunks sequentially instead of concurrently')
})

test('workflow acceptance: pipeline keeps per-item stage order while items overlap', async () => {
  const events: string[] = []
  let releaseGate: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  let stageOneArrivals = 0

  const outcome = await run(
    `const out = await pipeline([1, 2],
      async (prev, item) => { await agent('s1-' + item); return item * 10 },
      async (prev, item) => { await agent('s2-' + item); return prev + item })
     return out`,
    {
      async runAgent(prompt: string, _options: unknown, signal: AbortSignal) {
        events.push(`agent:${prompt}`)
        if (prompt.startsWith('s1-')) {
          stageOneArrivals += 1
          if (stageOneArrivals === 2) releaseGate()
        }
        await abortableGate(gate, signal)
        return prompt
      },
    },
    { timeoutMs: 2000 },
  )

  assertOk(outcome)
  assert.deepEqual(outcome.result, [11, 22])

  const firstStageOne = events.indexOf('agent:s1-1')
  const secondStageOne = events.indexOf('agent:s1-2')
  const firstStageTwo = events.indexOf('agent:s2-1')
  const secondStageTwo = events.indexOf('agent:s2-2')
  assert.ok(firstStageOne >= 0 && secondStageOne >= 0 && firstStageTwo >= 0 && secondStageTwo >= 0, events.join(','))
  assert.ok(firstStageOne < firstStageTwo, 'stage 1 of item 1 must run before stage 2 of item 1')
  assert.ok(secondStageOne < secondStageTwo, 'stage 1 of item 2 must run before stage 2 of item 2')
  assert.ok(secondStageOne < firstStageTwo, 'pipeline did not overlap the two items')
})

test('workflow acceptance: phase() and log() appear in the outcome', async () => {
  const outcome = await run("phase('review'); log('working'); return { n: 1 }", {
    async runAgent() {
      return 'unused'
    },
  })

  assertOk(outcome)
  assert.deepEqual(outcome.result, { n: 1 })
  assert.equal(outcome.phases[0]?.name, 'review')
  assert.equal(outcome.logs[0]?.message, 'working')
})

test('workflow acceptance: agent options and the abort signal reach the hook', async () => {
  let seenOptions: { label?: string; provider?: string } | undefined
  let seenSignal: AbortSignal | undefined

  const outcome = await run("return await agent('page', { label: 'Reviewer', provider: 'deepseek' })", {
    async runAgent(
      _prompt: string,
      options: { label?: string; provider?: string },
      signal: AbortSignal,
    ) {
      seenOptions = options
      seenSignal = signal
      return 'ok'
    },
  })

  assertOk(outcome)
  assert.equal(outcome.result, 'ok')
  assert.deepEqual(seenOptions, { label: 'Reviewer', provider: 'deepseek' })
  assert.ok(seenSignal instanceof AbortSignal, 'the hook did not receive an AbortSignal')
  assert.equal(outcome.agents[0]?.label, 'Reviewer')
  assert.equal(outcome.agents[0]?.provider, 'deepseek')
})

test('workflow acceptance: an agent rejection can be caught inside the script', async () => {
  const outcome = await run(
    "try { await agent('bad') } catch (error) { return 'caught: ' + error.message }",
    {
      async runAgent() {
        throw new Error('boom')
      },
    },
  )

  assertOk(outcome)
  assert.match(String(outcome.result), /caught: agent "bad" failed: boom/)
  assert.equal(outcome.agents.length, 1)
  assert.equal(outcome.agents[0]?.error, 'boom')
})

test('workflow acceptance: an uncaught agent rejection fails the run and keeps the agent record', async () => {
  const outcome = await run("return await agent('bad')", {
    async runAgent() {
      throw new Error('boom')
    },
  })

  assertFailed(outcome)
  assert.equal(outcome.errorKind, 'script')
  assert.match(outcome.error ?? '', /agent "bad" failed: boom/)
  assert.equal(outcome.agents.length, 1, 'a failed agent record must survive the failed run')
  assert.equal(outcome.agents[0]?.error, 'boom')
})

test('workflow acceptance: a syntax error fails as invalid-script', async () => {
  const outcome = await run('return (', {
    async runAgent() {
      return 'unused'
    },
  })

  assertFailed(outcome)
  assert.equal(outcome.errorKind, 'invalid-script')
  assert.equal(outcome.agents.length, 0)
})

test('workflow acceptance: non-JSON results fail as invalid-result', async () => {
  const scripts = [
    'return 1n',
    'return () => 1',
    'const a = {}; a.self = a; return a',
  ]

  for (const script of scripts) {
    const outcome = await run(script, {
      async runAgent() {
        return 'unused'
      },
    })
    assertFailed(outcome)
    assert.equal(outcome.errorKind, 'invalid-result', `script ${script} produced ${outcome.errorKind}`)
    assert.match(outcome.error ?? '', /JSON-serializable/)
  }
})

test('workflow acceptance: the vm context hides Node globals', async () => {
  const outcome = await run(
    'return { process: typeof process, require: typeof require, fetch: typeof fetch }',
    {
      async runAgent() {
        return 'unused'
      },
    },
  )

  assertOk(outcome)
  assert.deepEqual(outcome.result, { process: 'undefined', require: 'undefined', fetch: 'undefined' })
})

test('workflow acceptance: a runaway script hits the timeout instead of hanging', async () => {
  const started = Date.now()
  const outcome = await withDeadline(
    run('while (true) {}', {
      async runAgent() {
        return 'unused'
      },
    }, { timeoutMs: 100 }),
    5000,
  )
  const elapsed = Date.now() - started

  assertFailed(outcome)
  assert.equal(outcome.errorKind, 'timeout')
  assert.match(outcome.error ?? '', /timed out after 100ms/)
  assert.ok(elapsed < 4000, `the timeout did not return promptly (${elapsed}ms)`)
})

test('workflow acceptance: the script length cap fails before execution', async () => {
  const outcome = await run('return 12345', {
    async runAgent() {
      return 'unused'
    },
  }, { maxScriptLength: 8 })

  assertFailed(outcome)
  assert.equal(outcome.errorKind, 'invalid-script')
  assert.match(outcome.error ?? '', /limit is 8/)
  assert.equal(outcome.agents.length, 0)
})

test('workflow acceptance: invalid hooks surface as a script error naming runAgent', async () => {
  const outcome = await run("return await agent('x')", {})

  assertFailed(outcome)
  assert.equal(outcome.errorKind, 'script')
  assert.match(outcome.error ?? '', /hooks\.runAgent is not a function/)
  assert.equal(outcome.agents.length, 1)
  assert.equal(outcome.agents[0]?.error, 'hooks.runAgent is not a function')
})

// ---------------------------------------------------------------- 工具层

test('workflow acceptance: approved workflow returns the JSON envelope', async () => {
  await withHome(async (home) => {
    const requests: Array<Record<string, unknown>> = []
    const harness = await createHarness({
      home,
      cwd: home,
      ...QUIET,
      approve: async (request) => {
        requests.push(request as unknown as Record<string, unknown>)
        return true
      },
    })
    try {
      const starts = installSubagentSpy(harness)
      const script = "phase('p'); log('l'); return { n: 1 }"
      const result = await executeWorkflow(harness, script)

      assert.equal(result.isError, false)
      assert.equal(result.name, 'workflow')
      const envelope = JSON.parse(result.content) as Record<string, unknown>
      assert.equal(envelope.ok, true)
      assert.deepEqual(envelope.result, { n: 1 })
      assert.equal(envelope.agentsStarted, 0)
      assert.deepEqual(envelope.agents, [])
      assert.equal((envelope.phases as Array<{ name: string }>)[0]?.name, 'p')
      assert.equal((envelope.logs as Array<{ message: string }>)[0]?.message, 'l')
      assert.equal(starts(), 0, 'a script without agent() started a subagent')

      assert.equal(requests.length, 1)
      assert.equal(requests[0]?.kind, 'command')
      assert.equal(requests[0]?.tool, 'workflow')
      assert.equal(requests[0]?.command, script)
      assert.equal(requests[0]?.cwd, home)
    } finally {
      await harness.dispose()
    }
  })
})

test('workflow acceptance: a denied workflow starts no subagent and returns isError', async () => {
  await withHome(async (home) => {
    const requests: Array<Record<string, unknown>> = []
    const harness = await createHarness({
      home,
      cwd: home,
      ...QUIET,
      approve: async (request) => {
        requests.push(request as unknown as Record<string, unknown>)
        return false
      },
    })
    try {
      const starts = installSubagentSpy(harness)
      const script = "return await agent('must-not-run')"
      const result = await executeWorkflow(harness, script)

      assert.equal(result.isError, true)
      assert.match(result.content, /workflow rejected by policy/)
      assert.equal(starts(), 0, 'a denied script started a subagent')
      assert.equal(requests.length, 1)
      assert.equal(requests[0]?.command, script)
    } finally {
      await harness.dispose()
    }
  })
})

test('workflow acceptance: a workflow without an approval provider fails closed', async () => {
  await withHome(async (home) => {
    const harness = await createHarness({ home, cwd: home, ...QUIET })
    try {
      const starts = installSubagentSpy(harness)
      const result = await executeWorkflow(harness, "return await agent('must-not-run')")

      assert.equal(result.isError, true)
      assert.match(result.content, /no approval provider mounted/)
      assert.equal(starts(), 0, 'a script without approval started a subagent')
    } finally {
      await harness.dispose()
    }
  })
})

test('workflow acceptance: a tool-level script failure returns a JSON error envelope', async () => {
  await withHome(async (home) => {
    const harness = await createHarness({
      home,
      cwd: home,
      ...QUIET,
      approve: async () => true,
    })
    try {
      const starts = installSubagentSpy(harness)
      const result = await executeWorkflow(harness, "throw new Error('boom')")

      assert.equal(result.isError, true)
      const envelope = JSON.parse(result.content) as Record<string, unknown>
      assert.equal(envelope.ok, false)
      assert.equal(envelope.errorKind, 'script')
      assert.match(String(envelope.error), /boom/)
      assert.deepEqual(envelope.agents, [])
      assert.equal(starts(), 0)
    } finally {
      await harness.dispose()
    }
  })
})
