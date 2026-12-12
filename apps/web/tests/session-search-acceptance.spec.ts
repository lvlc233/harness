import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, appendFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHarness } from '@new-harness/base'
import { searchSessions } from '@new-harness/session-query'
import type { ProviderFactory } from '@new-harness/llm'
import { makeDistFixture } from './dist-fixture.ts'
import { withJudgeStub } from './judge-stub.ts'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const ALPHA_TITLE = 'Alpha needle notebook'
const BETA_TITLE = 'Beta NEEDLE only title'

interface SearchHome {
  home: string
  cwd: string
  alphaId: string
  betaId: string
  longText: string
}

async function createHarnessSession(home: string, cwd: string, title: string, userText: string, reply: string, toolText: string): Promise<string> {
  const factory: ProviderFactory = (_route) => ({
    async *stream(request) {
      const sawToolResult = request.messages.some((message) => message.role === 'tool')
      if (sawToolResult) {
        yield { type: 'text-delta' as const, text: reply }
      } else {
        yield { type: 'tool-call' as const, callId: 'call-v8', name: 'v8_probe_tool', arguments: '{}' }
      }
      yield { type: 'done' as const, finishReason: 'stop' as const, usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } }
    },
  })
  const harness = await createHarness({
    home,
    cwd,
    title,
    route: { provider: 'v8-script', model: 'v8-script' },
    llmFactory: withJudgeStub(factory),
    environment: false,
    instructions: false,
    skills: false,
    mcp: false,
    lsp: false,
    plugins: false,
    memory: false,
    sessionTools: false,
    subagents: false,
    team: false,
    schedule: false,
    feedback: false,
    goal: false,
  })
  try {
    harness.ctx.tools.declare({
      name: 'v8_probe_tool',
      description: 'returns a fixed text line for the acceptance fixture',
      parameters: { type: 'object', properties: {} },
      execute() {
        return { content: toolText }
      },
    })
    harness.agent.send({ content: userText })
    await harness.agent.whenIdle()
    return harness.sessionId
  } finally {
    await harness.dispose()
  }
}

async function buildSearchHome(root: string): Promise<SearchHome> {
  const home = path.join(root, 'home')
  const cwd = path.join(root, 'cwd')
  await mkdir(home)
  await mkdir(cwd)
  const longText = `${'A'.repeat(150)} needle ${'B'.repeat(200)}`
  const alphaId = await createHarnessSession(
    home,
    cwd,
    ALPHA_TITLE,
    `alpha user ${longText}`,
    'Alpha assistant NEEDLE upper',
    'Alpha tool result neeDle mixed',
  )
  const betaId = await createHarnessSession(
    home,
    cwd,
    BETA_TITLE,
    'beta user plain',
    'beta assistant plain',
    'beta tool result plain',
  )
  return { home, cwd, alphaId, betaId, longText }
}

interface NormalizedResult {
  sessionId: string
  title?: string
  matches: ReadonlyArray<{ seq: number; type: string; snippet: string }>
}

function normalizeResults(results: readonly NormalizedResult[]): unknown {
  return results.map((result) => ({
    sessionId: result.sessionId,
    title: result.title,
    matches: result.matches,
  }))
}

test('searchSessions matches title, user, assistant and tool text across sessions, case-insensitively', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v8-search-match-'))
  try {
    const { home, alphaId, betaId } = await buildSearchHome(root)

    const results = await searchSessions(home, 'needle')
    assert.equal(results.length, 2)
    const alpha = results.find((result) => result.sessionId === alphaId)
    const beta = results.find((result) => result.sessionId === betaId)
    assert.ok(alpha, 'the alpha session must be returned')
    assert.ok(beta, 'the beta session must be returned')

    assert.equal(alpha.title, ALPHA_TITLE)
    assert.deepEqual(alpha.matches.map((match) => match.type).sort(), ['assistant', 'title', 'tool', 'user'])
    for (const match of alpha.matches) {
      assert.ok(Number.isInteger(match.seq))
      if (match.type !== 'title') assert.ok(match.seq >= 0)
      assert.match(match.snippet, /needle/i)
    }

    assert.equal(beta.title, BETA_TITLE)
    assert.deepEqual(beta.matches, [{ seq: -1, type: 'title', snippet: BETA_TITLE }])

    const upperQuery = await searchSessions(home, 'NeEdLe')
    assert.deepEqual(upperQuery.map((result) => result.sessionId).sort(), results.map((result) => result.sessionId).sort())
    const alphaUpper = upperQuery.find((result) => result.sessionId === alphaId)
    assert.ok(alphaUpper)
    assert.deepEqual(alphaUpper.matches, alpha.matches)
    assert.deepEqual(await searchSessions(home, 'zzz-not-present'), [])

    const longMatch = alpha.matches.find((match) => match.type === 'user')
    assert.ok(longMatch)
    assert.ok(longMatch.snippet.length <= 160, `default snippet must be bounded, got ${longMatch.snippet.length}`)
    assert.match(longMatch.snippet, /needle/i)

    await assert.rejects(searchSessions(home, ''))
    await assert.rejects(searchSessions(home, 'needle', { limit: 0 }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('limit, perSession and snippetLength follow the documented caps', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v8-search-caps-'))
  try {
    const { home, alphaId, betaId } = await buildSearchHome(root)

    const perSession = await searchSessions(home, 'needle', { perSession: 2 })
    const alpha = perSession.find((result) => result.sessionId === alphaId)
    const beta = perSession.find((result) => result.sessionId === betaId)
    assert.ok(alpha && beta)
    assert.equal(alpha.matches.length, 2, 'perSession caps hits inside one session')
    assert.equal(beta.matches.length, 1)
    assert.ok(perSession.every((result) => result.matches.length <= 2))

    const limited = await searchSessions(home, 'needle', { limit: 1 })
    assert.equal(limited.reduce((total, result) => total + result.matches.length, 0), 1, 'limit caps total matches')

    const limitedTwo = await searchSessions(home, 'needle', { limit: 2 })
    assert.equal(limitedTwo.reduce((total, result) => total + result.matches.length, 0), 2)

    const short = await searchSessions(home, 'needle', { snippetLength: 40 })
    for (const result of short) {
      for (const match of result.matches) {
        assert.ok(match.snippet.length <= 40, `snippetLength 40 produced ${match.snippet.length} chars`)
      }
    }
    const clamped = await searchSessions(home, 'needle', { snippetLength: 1 })
    for (const result of clamped) {
      for (const match of result.matches) {
        assert.ok(match.snippet.length <= 40, 'snippetLength below 40 must clamp to 40')
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a malformed JSONL line is reported as skippedLines without dropping the session, and search re-reads the file', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v8-search-corrupt-'))
  try {
    const { home, alphaId, betaId } = await buildSearchHome(root)
    const alphaFile = path.join(home, 'sessions', `${alphaId}.jsonl`)
    const betaFile = path.join(home, 'sessions', `${betaId}.jsonl`)

    await appendFile(alphaFile, '{"broken":\n', 'utf8')
    const afterBadLine = await searchSessions(home, 'needle')
    const alpha = afterBadLine.find((result) => result.sessionId === alphaId)
    assert.ok(alpha, 'the corrupted session must still be reported')
    assert.equal(alpha.skippedLines, 1)
    assert.ok(alpha.matches.length >= 4, 'the readable lines must still produce matches')

    const betaBefore = afterBadLine.find((result) => result.sessionId === betaId)
    assert.ok(betaBefore)
    const betaBeforeCount = betaBefore.matches.length

    const betaLines = (await readFile(betaFile, 'utf8')).split('\n').filter((line) => line.length > 0)
    const nextSeq = betaLines.length - 1
    await appendFile(
      betaFile,
      `${JSON.stringify({ seq: nextSeq, time: Date.now(), type: 'user/message', data: { content: 'late needle event' } })}\n`,
      'utf8',
    )

    const fresh = await searchSessions(home, 'needle')
    const betaAfter = fresh.find((result) => result.sessionId === betaId)
    assert.ok(betaAfter)
    assert.equal(betaAfter.matches.length, betaBeforeCount + 1, 'a later search must read the appended line')
    assert.ok(
      betaAfter.matches.some((match) => match.type === 'user' && match.snippet.includes('late needle event')),
    )
    const alphaStillCorrupt = fresh.find((result) => result.sessionId === alphaId)
    assert.equal(alphaStillCorrupt?.skippedLines, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('GET /api/sessions/search returns session-query results and rejects malformed parameters', { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v8-search-http-'))
  const dist = await makeDistFixture()
  const oldDist = process.env.HARNESS_DIST
  process.env.HARNESS_DIST = dist
  try {
    const { home, cwd, alphaId, betaId } = await buildSearchHome(root)
    const { startWebHost } = await import('@new-harness/web')
    const web = await startWebHost({ port: 0, home, cwd })
    try {
      const response = await fetch(new URL('/api/sessions/search?q=needle&limit=2', web.url))
      assert.equal(response.status, 200)
      const body = (await response.json()) as {
        query: string
        limit?: number
        results: Array<{ sessionId: string; title?: string; matches: Array<{ seq: number; type: string; snippet: string }> }>
      }
      assert.equal(body.query, 'needle')
      assert.equal(body.limit, 2)
      const direct = await searchSessions(home, 'needle', { limit: 2 })
      assert.deepEqual(normalizeResults(body.results), normalizeResults(direct))
      assert.deepEqual(body.results.map((result) => result.sessionId).sort(), [alphaId, betaId].sort())
      for (const result of body.results) {
        for (const match of result.matches) {
          assert.ok(Number.isInteger(match.seq))
          assert.ok(['title', 'user', 'assistant', 'tool'].includes(match.type))
          assert.equal(typeof match.snippet, 'string')
        }
      }

      const empty = await fetch(new URL('/api/sessions/search?q=zzz-not-present', web.url))
      assert.equal(empty.status, 200)
      const emptyBody = (await empty.json()) as { results: unknown[] }
      assert.deepEqual(emptyBody.results, [])

      const invalidPaths = [
        '/api/sessions/search',
        '/api/sessions/search?q=',
        '/api/sessions/search?limit=2',
        '/api/sessions/search?q=needle&limit=0',
        '/api/sessions/search?q=needle&limit=-1',
        '/api/sessions/search?q=needle&limit=1.5',
        '/api/sessions/search?q=needle&limit=abc',
      ]
      for (const pathname of invalidPaths) {
        const invalid = await fetch(new URL(pathname, web.url))
        assert.equal(invalid.status, 400, `${pathname} must be rejected`)
        const payload = (await invalid.json()) as { error?: string }
        assert.equal(typeof payload.error, 'string')
      }
    } finally {
      await web.close()
    }
  } finally {
    if (oldDist === undefined) delete process.env.HARNESS_DIST
    else process.env.HARNESS_DIST = oldDist
    await rm(dist, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('the CLI sessions search command returns the same hits as searchSessions in JSON and text', { timeout: 180_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'v8-search-cli-'))
  try {
    const { home, alphaId, betaId } = await buildSearchHome(root)
    const json = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'apps/cli/src/bin.ts', 'sessions', 'search', 'needle', '--json', '--limit', '5', '--home', home],
      { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 },
    )
    assert.equal(json.error, undefined)
    assert.equal(json.status, 0, json.stderr)
    const payload = JSON.parse(json.stdout) as {
      query: string
      results: Array<{ sessionId: string; title?: string; matches: Array<{ seq: number; type: string; snippet: string }> }>
    }
    assert.equal(payload.query, 'needle')
    const direct = await searchSessions(home, 'needle', { limit: 5 })
    assert.deepEqual(normalizeResults(payload.results), normalizeResults(direct))
    assert.deepEqual(payload.results.map((result) => result.sessionId).sort(), [alphaId, betaId].sort())

    const text = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'apps/cli/src/bin.ts', 'sessions', 'search', 'needle', '--home', home],
      { cwd: repoRoot, encoding: 'utf8', timeout: 120_000 },
    )
    assert.equal(text.error, undefined)
    assert.equal(text.status, 0, text.stderr)
    assert.ok(text.stdout.includes(ALPHA_TITLE), 'the text form prints the matched session title')
    assert.ok(text.stdout.includes(BETA_TITLE))
    assert.match(text.stdout, /needle/i)
    for (const result of direct) {
      for (const match of result.matches) {
        if (match.type !== 'title') {
          assert.ok(
            text.stdout.includes(`${match.type}:${match.seq}`),
            `the text form must report ${match.type}:${match.seq} from the same result set`,
          )
        }
      }
    }
    const printedLines = text.stdout.trim().split('\n').filter((line) => line.length > 0)
    assert.ok(
      printedLines.length >= direct.reduce((total, result) => total + result.matches.length, 0),
      'the text form must print a line per hit',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
