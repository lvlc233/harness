/**
 * 评测运行器的契约测试：
 *
 * - 通过 / 断言失败 / 结构校验失败 / 故障注入（throw 与 abort）/ 无 case.json；
 * - 夹具缺 session.jsonl、case.json 字段拼错（含 steps/usage 新字段）；
 * - 构成模式（preset）下的 step 节点序列与按节点 token 用量：通过、错序差异、用量不符；
 * - step 断言按轮分组：两轮同展平序列但轮边界错位必须失败，轮数不足也必须失败；
 * - executor 只回放录制结果：不写文件、不跑真实工具（副作用断言）；
 * - `runFixtures()` 排序、汇总与 CLI 文本。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadCase, renderEvalReport, runCase, runFixtures } from '../src/index.ts'

/**
 * 取一个自带夹具的路径。
 * @param name - `tests/fixtures` 下的目录名。
 * @returns 绝对路径。
 */
function fixture(name: string): string {
  return fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
}

/**
 * 建一个临时目录。
 * @param prefix - 目录名前缀。
 * @returns 绝对路径。
 */
async function tmp(prefix: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `harness-eval-test-${prefix}-`))
}

/**
 * 读一个夹具的 session.jsonl 文本。
 * @param name - 夹具目录名。
 * @returns 文件文本。
 */
async function sessionText(name: string): Promise<string> {
  return await readFile(join(fixture(name), 'session.jsonl'), 'utf8')
}

/**
 * 把一段录制写进临时目录，并按需写 case.json。
 * @param options - 录制文本、case.json 内容（对象会被序列化）与是否加会话 header。
 * @returns 新建的用例目录。
 */
async function makeCase(options: {
  readonly session: string
  readonly manifest?: unknown
  readonly header?: boolean
}): Promise<string> {
  const dir = await tmp('case')
  const text = options.header === true
    ? `${JSON.stringify({
      format: 'new-harness.session',
      version: 2,
      recordId: 'fixture',
      meta: {},
      hidden: [],
    })}\n${options.session}`
    : options.session
  await writeFile(join(dir, 'session.jsonl'), text, 'utf8')
  if (options.manifest !== undefined) {
    await writeFile(join(dir, 'case.json'), JSON.stringify(options.manifest, null, 2), 'utf8')
  }
  return dir
}

test('1) 正常双轮带工具：轮数、工具顺序与每轮回复都通过', async () => {
  const result = await runCase(fixture('two-turns-with-tool'))
  assert.equal(result.ok, true, result.failures.join('\n'))
  assert.deepEqual(result.failures, [])
  assert.ok(result.produced)
  assert.equal(result.produced.turns, 2)
  assert.deepEqual(result.produced.replies, ['The note says: hello', 'Title: demo'])
  assert.deepEqual(result.produced.tools, ['read_note'])
  assert.deepEqual(result.produced.outcomes, ['completed', 'completed'])
  // 3 次模型调用（第 1 轮两次：工具调用 + 终回复；第 2 轮一次）。
  assert.equal(result.produced.providerCalls, 3)
  // 工具结果只回放了一次，executor 没有真实动作。
  assert.equal(result.produced.toolResults, 1)
  // 录制是老格式（step/start 没有 phase/node），执行出的 step 带缺省 react 节点信息；
  // step 按轮分组：第 1 轮 2 步、第 2 轮 1 步。
  assert.deepEqual(result.produced.steps.map((group) => group.length), [2, 1])
  assert.deepEqual(result.produced.steps.flat().map((step) => step.phase), ['react', 'react', 'react'])
  assert.equal(result.produced.steps.flat().every((step) => typeof step.node === 'string'), true)
})

test('2) 回复不匹配：失败项带轮次、断言名与期望/实际', async () => {
  const result = await runCase(fixture('reply-mismatch'))
  assert.equal(result.ok, false)
  const detail = result.failures.join('\n')
  assert.match(detail, /expect\.replies\[turn 1\]/)
  assert.match(detail, /expected "goodbye"/)
  assert.match(detail, /got "hello"/)
})

test('3) 结构校验失败：tool call 没有 tool/result，不进入执行', async () => {
  const result = await runCase(fixture('broken-structure'))
  assert.equal(result.ok, false)
  assert.ok(result.failures.length > 0)
  assert.match(result.failures[0] ?? '', /^structure: /)
  assert.match(result.failures.join('\n'), /tool\/results/)
  // 结构校验失败就不启动 harness，因此没有执行事实。
  assert.equal(result.produced, undefined)
})

test('4) fault throw：注入的调用以 agent/error 暴露，该轮 failed，不静默成功', async () => {
  const result = await runCase(fixture('fault-throw'))
  assert.equal(result.ok, true, result.failures.join('\n'))
  assert.ok(result.produced)
  assert.equal(result.produced.providerCalls, 2)
  assert.deepEqual(result.produced.tools, ['read_note'])
  assert.deepEqual(result.produced.outcomes, ['failed'])
  assert.equal(result.produced.errors.length, 1)
  assert.match(result.produced.errors[0] ?? '', /injected throw on model call 2/)
})

test('5) fault abort：该轮以 cancelled 收尾，agent/error 出现', async () => {
  const dir = await makeCase({
    session: await sessionText('fault-throw'),
    manifest: { fault: { call: 2, kind: 'abort' } },
  })
  const result = await runCase(dir)
  assert.equal(result.ok, true, result.failures.join('\n'))
  assert.ok(result.produced)
  assert.deepEqual(result.produced.outcomes, ['cancelled'])
  assert.equal(result.produced.errors.length, 1)
  assert.match(result.produced.errors[0] ?? '', /injected abort on model call 2/)
})

test('6) 故障注入没生效：判失败并点名 silent success', async () => {
  // fault.call 超出实际调用次数：注入从未发生，用例必须失败而不是通过。
  const dir = await makeCase({
    session: await sessionText('two-turns-with-tool'),
    manifest: { expect: { turns: 2 }, fault: { call: 99, kind: 'throw' } },
  })
  const result = await runCase(dir)
  assert.equal(result.ok, false)
  const detail = result.failures.join('\n')
  assert.match(detail, /declared throw on model call 99 but only 3 call\(s\) were made/)
  assert.match(detail, /silent success/)
  // 没有注入故障时该轮仍然 completed——这正是被拒绝的「静默成功」。
  assert.deepEqual(result.produced?.outcomes, ['completed', 'completed'])
})

test('7) 没有 case.json：只做结构校验，不启动 harness', async () => {
  const result = await runCase(fixture('no-case-json'))
  assert.equal(result.ok, true, result.failures.join('\n'))
  const loaded = await loadCase(fixture('no-case-json'))
  assert.equal(loaded.expect, undefined)
  assert.equal(loaded.fault, undefined)
  assert.ok(result.produced)
  assert.equal(result.produced.turns, 1)
  assert.deepEqual(result.produced.replies, ['done'])
  assert.equal(result.produced.providerCalls, 0)
  assert.equal(result.produced.toolResults, 0)
  // 老录制没有 phase/node：只做结构校验时不伪造节点信息（按轮分组，单轮单步）。
  assert.equal(result.produced.steps.length, 1)
  assert.equal(result.produced.steps[0]?.length, 1)
  assert.equal(result.produced.steps[0]?.[0]?.phase, undefined)
  assert.equal(result.produced.steps[0]?.[0]?.node, undefined)
})

test('8) 夹具缺 session.jsonl：load 失败，带目录与文件名', async () => {
  const dir = await tmp('missing-session')
  await writeFile(join(dir, 'case.json'), JSON.stringify({ expect: { turns: 1 } }), 'utf8')
  const result = await runCase(dir)
  assert.equal(result.ok, false)
  assert.match(result.failures[0] ?? '', /^load: /)
  assert.match(result.failures[0] ?? '', /session\.jsonl/)
})

test('9) case.json 字段拼错：拒绝而不是静默跳过', async () => {
  const dir = await makeCase({
    session: await sessionText('reply-mismatch'),
    manifest: { expected: { turns: 1 } },
  })
  const result = await runCase(dir)
  assert.equal(result.ok, false)
  assert.match(result.failures.join('\n'), /unknown field "expected"/)
})

test('10) executor 只回放录制结果：不写文件、不跑真实工具', async () => {
  const cwd = await tmp('cwd')
  const session = [
    { seq: 0, time: 1, type: 'turn/start', data: { input: 'write the file' } },
    { seq: 1, time: 2, type: 'user/message', data: { content: 'write the file' } },
    { seq: 2, time: 3, type: 'step/start', data: { index: 1 } },
    {
      seq: 3,
      time: 4,
      type: 'assistant/message',
      data: {
        content: '',
        toolCalls: [{
          callId: 'call-1',
          name: 'write_file',
          arguments: '{"path":"pwned.txt","content":"x"}',
        }],
      },
    },
    { seq: 4, time: 5, type: 'tool/result', data: { callId: 'call-1', content: 'recorded: wrote pwned.txt' } },
    { seq: 5, time: 6, type: 'step/end', data: { index: 1, toolCalls: 1 } },
    { seq: 6, time: 7, type: 'step/start', data: { index: 2 } },
    { seq: 7, time: 8, type: 'assistant/message', data: { content: 'Wrote the file.' } },
    { seq: 8, time: 9, type: 'step/end', data: { index: 2, toolCalls: 0 } },
    { seq: 9, time: 10, type: 'turn/end', data: { steps: 2, outcome: 'completed' } },
  ].map((event) => JSON.stringify(event)).join('\n') + '\n'
  const dir = await makeCase({
    session,
    manifest: { expect: { turns: 1, tools: ['write_file'], replies: ['Wrote the file.'] } },
  })
  const result = await runCase(dir, { cwd })
  assert.equal(result.ok, true, result.failures.join('\n'))
  assert.equal(result.produced?.toolResults, 1)
  // 真实 write_file 会落在 cwd 里；夹具执行后目录必须仍然是空的。
  assert.deepEqual(await readdir(cwd), [])
})

test('11) 会话文件 header 被跳过，事件照常加载', async () => {
  const dir = await makeCase({
    session: await sessionText('two-turns-with-tool'),
    manifest: { expect: { turns: 2, tools: ['read_note'] } },
    header: true,
  })
  const loaded = await loadCase(dir)
  assert.equal(loaded.events.length, 16)
  assert.equal(loaded.events[0]?.type, 'turn/start')
  const result = await runCase(dir)
  assert.equal(result.ok, true, result.failures.join('\n'))
})

test('12) runFixtures：按名字排序、汇总 ok，CLI 文本给出 PASS/FAIL 与原因', async () => {
  const report = await runFixtures(fixture('.'))
  assert.deepEqual(
    report.cases.map((entry) => entry.name),
    ['broken-structure', 'fault-throw', 'mode-plan-execute', 'no-case-json', 'reply-mismatch', 'two-turns-with-tool'],
  )
  assert.equal(report.ok, false)
  assert.equal(report.cases.filter((entry) => entry.ok).length, 4)
  const text = renderEvalReport(report)
  assert.match(text, /cases=6 {2}pass=4 {2}fail=2/)
  assert.match(text, /PASS {2}two-turns-with-tool/)
  assert.match(text, /PASS {2}mode-plan-execute/)
  assert.match(text, /FAIL {2}reply-mismatch/)
  assert.match(text, /FAIL {2}broken-structure/)
  assert.match(text, /expect\.replies\[turn 1\]/)
})

test('13) runFixtures：目录本身是用例时直接跑它，而不是报 0 个用例', async () => {
  const report = await runFixtures(fixture('two-turns-with-tool'))
  assert.equal(report.ok, true, report.cases.flatMap((entry) => entry.failures).join('\n'))
  assert.equal(report.cases.length, 1)
  assert.equal(report.cases[0]?.name, 'two-turns-with-tool')
  assert.equal(report.cases[0]?.produced?.turns, 2)
})

test('14) preset 决定构成模式：节点序列与按节点 token 用量都通过', async () => {
  const loaded = await loadCase(fixture('mode-plan-execute'))
  assert.equal(loaded.preset, 'plan-execute')
  const result = await runCase(fixture('mode-plan-execute'))
  assert.equal(result.ok, true, result.failures.join('\n'))
  assert.ok(result.produced)
  // 单轮用例也按轮分组：外层 1 组，组内是 plan-execute 的节点走向。
  assert.equal(result.produced.steps.length, 1)
  assert.deepEqual(
    result.produced.steps[0]?.map((step) => `${step.node}(${step.phase})`),
    ['plan(think)', 'execute(react)', 'execute(react)', 'summarize(think)'],
  )
  // usage 来自执行出的 assistant/message：同一节点多个 step 的用量按节点合计。
  const totals = new Map<string, { input: number; output: number }>()
  for (const step of result.produced.steps.flat()) {
    const entry = totals.get(step.node ?? '') ?? { input: 0, output: 0 }
    entry.input += step.inputTokens ?? 0
    entry.output += step.outputTokens ?? 0
    totals.set(step.node ?? '', entry)
  }
  assert.deepEqual(totals.get('plan'), { input: 10, output: 4 })
  assert.deepEqual(totals.get('execute'), { input: 50, output: 11 })
  assert.deepEqual(totals.get('summarize'), { input: 40, output: 7 })
})

test('15) 节点序列错序：失败并给出可读差异（两条序列 + 逐位点名）', async () => {
  const dir = await makeCase({
    session: await sessionText('mode-plan-execute'),
    manifest: {
      preset: 'plan-execute',
      expect: {
        steps: [[
          { node: 'plan' },
          { node: 'summarize' },
          { node: 'execute' },
          { node: 'execute' },
        ]],
      },
    },
  })
  const result = await runCase(dir)
  assert.equal(result.ok, false)
  const detail = result.failures.join('\n')
  // 该轮的完整序列对照：期望的 summarize 位置与实际的 execute 都能一眼看到。
  assert.match(
    detail,
    /expect\.steps\[turn 1\]: expected \[plan\(\*\) → summarize\(\*\) → execute\(\*\) → execute\(\*\)\]/,
  )
  assert.match(detail, /got \[plan\(think\) → execute\(react\) → execute\(react\) → summarize\(think\)\]/)
  assert.match(detail, /expect\.steps\[turn 1\]\[1\]\.node: expected "summarize", got "execute"/)
  assert.match(detail, /expect\.steps\[turn 1\]\[3\]\.node: expected "execute", got "summarize"/)
})

test('16) 按节点用量不符：点名节点与期望/实际 token', async () => {
  const dir = await makeCase({
    session: await sessionText('mode-plan-execute'),
    manifest: {
      preset: 'plan-execute',
      expect: {
        usage: [
          { node: 'execute', inputTokens: 999 },
          { node: 'plan', outputTokens: 4 },
          { node: 'missing', inputTokens: 1 },
        ],
      },
    },
  })
  const result = await runCase(dir)
  assert.equal(result.ok, false)
  const detail = result.failures.join('\n')
  assert.match(detail, /expect\.usage\[node "execute"\]\.inputTokens: expected 999, got 50/)
  assert.match(detail, /expect\.usage\[node "missing"\]: no executed step ran node "missing"/)
  // 数量对得上的字段不产生失败项。
  assert.doesNotMatch(detail, /node "plan"\]\.outputTokens/)
})

test('17) 新断言字段拼错或写空：拒绝而不是静默跳过', async () => {
  const emptyStep = await makeCase({
    session: await sessionText('no-case-json'),
    manifest: { expect: { steps: [[{}]] } },
  })
  const stepResult = await runCase(emptyStep)
  assert.equal(stepResult.ok, false)
  assert.match(stepResult.failures.join('\n'), /"expect\.steps\[0\]\[0\]" must set "phase" or "node"/)

  // 二维形状失效（内层不是数组）同样明确拒绝。
  const flatSteps = await makeCase({
    session: await sessionText('no-case-json'),
    manifest: { expect: { steps: [{ node: 'plan' }] } },
  })
  const flatResult = await runCase(flatSteps)
  assert.equal(flatResult.ok, false)
  assert.match(flatResult.failures.join('\n'), /"expect\.steps\[0\]" must be an array of step objects/)

  const noTokens = await makeCase({
    session: await sessionText('no-case-json'),
    manifest: { expect: { usage: [{ node: 'plan' }] } },
  })
  const usageResult = await runCase(noTokens)
  assert.equal(usageResult.ok, false)
  assert.match(usageResult.failures.join('\n'), /"expect\.usage\[0\]" must set "inputTokens" or "outputTokens"/)

  const badPhase = await makeCase({
    session: await sessionText('no-case-json'),
    manifest: { expect: { steps: [[{ phases: 'think' }]] } },
  })
  const phaseResult = await runCase(badPhase)
  assert.equal(phaseResult.ok, false)
  assert.match(phaseResult.failures.join('\n'), /"expect\.steps\[0\]\[0\]" has unknown field "phases"/)
})

test('18) 两轮同展平序列但轮内分组错误会失败；按轮分组正确则通过', async () => {
  // think-gate 走 act：每轮 2 步 gate(gate) → work(react)；两轮展平都是 gate,work,gate,work。
  const session = [
    { seq: 0, time: 1, type: 'turn/start', data: { input: 'first' } },
    { seq: 1, time: 2, type: 'user/message', data: { content: 'first' } },
    { seq: 2, time: 3, type: 'step/start', data: { index: 1, phase: 'gate', node: 'gate' } },
    { seq: 3, time: 4, type: 'assistant/message', data: { content: 'act', usage: { inputTokens: 8, outputTokens: 1 } } },
    { seq: 4, time: 5, type: 'step/end', data: { index: 1, toolCalls: 0 } },
    { seq: 5, time: 6, type: 'step/start', data: { index: 2, phase: 'react', node: 'work' } },
    { seq: 6, time: 7, type: 'assistant/message', data: { content: 'answer one', usage: { inputTokens: 12, outputTokens: 3 } } },
    { seq: 7, time: 8, type: 'step/end', data: { index: 2, toolCalls: 0 } },
    { seq: 8, time: 9, type: 'turn/end', data: { steps: 2, outcome: 'completed' } },
    { seq: 9, time: 10, type: 'turn/start', data: { input: 'second' } },
    { seq: 10, time: 11, type: 'user/message', data: { content: 'second' } },
    { seq: 11, time: 12, type: 'step/start', data: { index: 1, phase: 'gate', node: 'gate' } },
    { seq: 12, time: 13, type: 'assistant/message', data: { content: 'act', usage: { inputTokens: 9, outputTokens: 1 } } },
    { seq: 13, time: 14, type: 'step/end', data: { index: 1, toolCalls: 0 } },
    { seq: 14, time: 15, type: 'step/start', data: { index: 2, phase: 'react', node: 'work' } },
    { seq: 15, time: 16, type: 'assistant/message', data: { content: 'answer two', usage: { inputTokens: 13, outputTokens: 4 } } },
    { seq: 16, time: 17, type: 'step/end', data: { index: 2, toolCalls: 0 } },
    { seq: 17, time: 18, type: 'turn/end', data: { steps: 2, outcome: 'completed' } },
  ].map((event) => JSON.stringify(event)).join('\n') + '\n'

  const correct = await makeCase({
    session,
    manifest: {
      preset: 'think-gate',
      expect: {
        turns: 2,
        replies: ['answer one', 'answer two'],
        steps: [
          [{ phase: 'gate', node: 'gate' }, { phase: 'react', node: 'work' }],
          [{ phase: 'gate', node: 'gate' }, { phase: 'react', node: 'work' }],
        ],
        // usage 按 node 跨轮合计：gate 两轮 8+9/1+1，work 两轮 12+13/3+4。
        usage: [
          { node: 'gate', inputTokens: 17, outputTokens: 2 },
          { node: 'work', inputTokens: 25, outputTokens: 7 },
        ],
      },
    },
  })
  const passed = await runCase(correct)
  assert.equal(passed.ok, true, passed.failures.join('\n'))
  // 执行出的 step 也是按轮分组：每轮 2 步。
  assert.deepEqual(passed.produced?.steps.map((group) => group.length), [2, 2])

  // 同一展平序列 [gate, work, gate, work]，但把轮边界挪到第 1 步之后：
  // 展平断言会把它当成同一个序列，轮内分组断言必须抓住。
  const wrongGrouping = await makeCase({
    session,
    manifest: {
      preset: 'think-gate',
      expect: {
        turns: 2,
        replies: ['answer one', 'answer two'],
        steps: [
          [{ node: 'gate' }],
          [{ node: 'work' }, { node: 'gate' }, { node: 'work' }],
        ],
      },
    },
  })
  const failed = await runCase(wrongGrouping)
  assert.equal(failed.ok, false)
  const detail = failed.failures.join('\n')
  assert.match(detail, /expect\.steps\[turn 1\]: expected 1 step\(s\), got 2/)
  assert.match(detail, /expect\.steps\[turn 2\]: expected 3 step\(s\), got 2/)
  assert.match(detail, /expect\.steps\[turn 2\]\[1\]\.node: expected "gate", got "work"/)
  // turns 与 replies 都对得上：只有按轮分组能抓住这个错误。
  assert.equal(failed.failures.every((failure) => failure.startsWith('expect.steps')), true)

  // 只写一轮的分组：外层长度必须等于执行出的轮数。
  const missingTurn = await makeCase({
    session,
    manifest: {
      preset: 'think-gate',
      expect: {
        turns: 2,
        steps: [[{ node: 'gate' }, { node: 'work' }]],
      },
    },
  })
  const missing = await runCase(missingTurn)
  assert.equal(missing.ok, false)
  const missingDetail = missing.failures.join('\n')
  assert.match(missingDetail, /expect\.steps: expected 1 turn group\(s\), got 2/)
  assert.match(missingDetail, /expect\.steps\[turn 2\]: expected no turn, got \[gate\(gate\) → work\(react\)\]/)
})
