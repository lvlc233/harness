/**
 * 评测运行器的契约测试：
 *
 * - 通过 / 断言失败 / 结构校验失败 / 故障注入（throw 与 abort）/ 无 case.json；
 * - 夹具缺 session.jsonl、case.json 字段拼错：拒绝而不是静默跳过；
 * - `case.json.mode` 选择 Agent 模式；未知模式失败关闭；
 * - executor 只回放录制结果：不写文件、不跑真实工具（副作用断言）；
 * - `runFixtures()` 排序、汇总与 CLI 文本。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SESSION_FORMAT_VERSION } from '@new-harness/session-persistence-jsonl'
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
      version: SESSION_FORMAT_VERSION,
      recordId: 'fixture',
      meta: {},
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
    ['broken-structure', 'fault-throw', 'no-case-json', 'reply-mismatch', 'two-turns-with-tool'],
  )
  assert.equal(report.ok, false)
  assert.equal(report.cases.filter((entry) => entry.ok).length, 3)
  const text = renderEvalReport(report)
  assert.match(text, /cases=5 {2}pass=3 {2}fail=2/)
  assert.match(text, /PASS {2}two-turns-with-tool/)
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

test('14) case.json.mode 选择 Agent 模式：chat 单次推理拒绝工具调用', async () => {
  const dir = await makeCase({
    session: await sessionText('two-turns-with-tool'),
    manifest: { mode: 'chat', expect: { turns: 2 } },
  })
  const loaded = await loadCase(dir)
  assert.equal(loaded.mode, 'chat')
  const result = await runCase(dir)
  assert.equal(result.ok, false)
  const detail = result.failures.join('\n')
  // chat 的组织方式不允许工具调用：该轮失败关闭，而不是把工具面偷偷补上。
  assert.match(detail, /organization single does not allow tool calls/)
})

test('15) case.json.mode=react 时同一录制正常回放', async () => {
  const dir = await makeCase({
    session: await sessionText('two-turns-with-tool'),
    manifest: { mode: 'react', expect: { turns: 2, tools: ['read_note'] } },
  })
  const result = await runCase(dir)
  assert.equal(result.ok, true, result.failures.join('\n'))
  assert.deepEqual(result.produced?.tools, ['read_note'])
})

test('16) 未知模式失败关闭：不静默回落到 react', async () => {
  const dir = await makeCase({
    session: await sessionText('two-turns-with-tool'),
    manifest: { mode: 'missing-mode', expect: { turns: 2 } },
  })
  const result = await runCase(dir)
  assert.equal(result.ok, false)
  assert.match(result.failures.join('\n'), /unknown agent mode "missing-mode"/)
})

test('17) 临时 home 里的自定义模式文件可被 case.json.mode 选中', async () => {
  const home = await tmp('mode-home')
  await mkdir(join(home, 'modes'), { recursive: true })
  await writeFile(join(home, 'modes', 'review.md'), [
    '---',
    'id: review',
    'description: read-only review loop',
    'capabilities:',
    '  model:',
    '    required: true',
    '  tools:',
    '    required: false',
    'organization: tool-loop',
    '---',
    '',
    'Review the diff and report findings.',
    '',
  ].join('\n'), 'utf8')
  const dir = await makeCase({
    session: await sessionText('two-turns-with-tool'),
    manifest: { mode: 'review', expect: { turns: 2, tools: ['read_note'] } },
  })
  const result = await runCase(dir, { home })
  assert.equal(result.ok, true, result.failures.join('\n'))
  assert.deepEqual(result.produced?.tools, ['read_note'])
})

test('18) case.json 的 mode 类型不对：拒绝而不是静默跳过', async () => {
  const notString = await makeCase({
    session: await sessionText('no-case-json'),
    manifest: { mode: 5 },
  })
  const result = await runCase(notString)
  assert.equal(result.ok, false)
  assert.match(result.failures.join('\n'), /"mode" must be a non-empty string/)

  // 旧词 `preset` 不再是合法字段：不保留兼容别名。
  const legacy = await makeCase({
    session: await sessionText('no-case-json'),
    manifest: { preset: 'plan-execute' },
  })
  const legacyResult = await runCase(legacy)
  assert.equal(legacyResult.ok, false)
  assert.match(legacyResult.failures.join('\n'), /unknown field "preset"/)
})
