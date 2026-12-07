/**
 * 本地 headless provider 的契约测试：命令参数、DOM 转文本、超时与临时目录清理、
 * 可执行文件解析、URL 白名单、截图路径。全部用注入 runner，不真的起浏览器；
 * 最后一条是“机器上真有 Edge/Chrome 才跑”的可选集成用例。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { rm, mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { LocalBrowserProvider, findBrowserExecutable } from '../src/index.ts'
import type {
  BrowserProcessOptions,
  BrowserProcessResult,
  BrowserProcessRunner,
  LocalBrowserOptions,
} from '../src/index.ts'

/** 一个假的浏览器路径；测试里配合 `exists` 使用，不依赖真实安装。 */
const FAKE_EXE = 'C:\\fake\\msedge.exe'

/** 覆盖 provider 选项的测试输入；`result` 是假 runner 的返回片段。 */
type BootOptions = LocalBrowserOptions & { readonly result?: Partial<BrowserProcessResult> }

/**
 * 记录调用的 runner。
 * @param result - 要返回的进程结果片段。
 * @returns runner 与调用记录。
 */
function recording(result: Partial<BrowserProcessResult> = {}) {
  const calls: Array<{ executable: string; args: readonly string[]; options: BrowserProcessOptions }> = []
  const run: BrowserProcessRunner = async (executable, args, options) => {
    calls.push({ executable, args, options })
    return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false, ...result }
  }
  return { run, calls }
}

/**
 * 在临时父目录上建 provider，便于断言 user-data-dir 被删掉。
 * @param overrides - 覆盖 provider 选项与假 runner 的返回值。
 * @returns provider、临时父目录与调用记录。
 */
async function boot(overrides: BootOptions = {}) {
  const tempRoot = await mkdtemp(join(tmpdir(), 'harness-browser-local-'))
  const { result, ...options } = overrides
  const recorder = recording(result)
  const provider = new LocalBrowserProvider({
    executablePath: FAKE_EXE,
    exists: (path: string) => path === FAKE_EXE,
    tempRoot,
    run: recorder.run,
    ...options,
  })
  return { provider, tempRoot, calls: recorder.calls }
}

/**
 * 取某个前缀的参数值。
 * @param args - 完整参数。
 * @param prefix - 形如 `--user-data-dir=` 的前缀。
 * @returns 前缀之后的值；没有时为 undefined。
 */
function argValue(args: readonly string[], prefix: string): string | undefined {
  const match = args.find((arg) => arg.startsWith(prefix))
  return match === undefined ? undefined : match.slice(prefix.length)
}

const PAGE_HTML = '<html><head><title>  Harness &amp; Page </title><base href="/deep/"></head>'
  + '<body><script>bad()</script><style>.x{color:red}</style><h1>Hello</h1>'
  + '<p>Line&nbsp;one</p><noscript>nope</noscript></body></html>'

test('1) 抓取参数、标题、正文与最终地址', async () => {
  const { provider, tempRoot, calls } = await boot({ result: { stdout: PAGE_HTML } })
  const page = await provider.fetchPage('https://example.com/a?b=1', { waitMs: 1500, timeoutMs: 2000 })
  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.executable, FAKE_EXE)
  assert.ok(call.args.includes('--headless=new'))
  assert.ok(call.args.includes('--disable-gpu'))
  assert.ok(call.args.includes('--no-first-run'))
  assert.ok(call.args.includes('--virtual-time-budget=1500'))
  assert.ok(call.args.includes('--dump-dom'))
  assert.equal(call.args.at(-1), 'https://example.com/a?b=1')
  assert.equal(call.options.timeoutMs, 2000)

  const profileDir = argValue(call.args, '--user-data-dir=')
  assert.ok(profileDir !== undefined && profileDir.length > 0)
  // 用完即删：临时 profile 目录不该留下来。
  assert.equal(existsSync(profileDir), false)

  assert.equal(page.url, 'https://example.com/a?b=1')
  // `--dump-dom` 看不到重定向，`<base href>` 是唯一的最终地址线索。
  assert.equal(page.finalUrl, 'https://example.com/deep/')
  assert.equal(page.title, 'Harness & Page')
  assert.equal(page.text, 'Hello\nLine one')
  assert.doesNotMatch(page.text, /bad\(\)|color:red|nope/)
  await rm(tempRoot, { recursive: true, force: true })
})

test('2) 正文按字符上限截断，并标记被省略的字符数', async () => {
  const capped = await boot({ result: { stdout: PAGE_HTML }, maxTextChars: 5 })
  const page = await capped.provider.fetchPage('https://example.com/')
  assert.match(page.text, /^Hello\n\[truncated: \d+ chars omitted\]$/)
  const full = await boot({ result: { stdout: PAGE_HTML } })
  assert.equal((await full.provider.fetchPage('https://example.com/')).text, 'Hello\nLine one')
  await rm(capped.tempRoot, { recursive: true, force: true })
  await rm(full.tempRoot, { recursive: true, force: true })
})

test('3) 超时抛 BROWSER_TIMEOUT，并清理临时 profile 目录', async () => {
  const { provider, tempRoot, calls } = await boot({ result: { timedOut: true } })
  await assert.rejects(
    () => provider.fetchPage('https://example.com/', { timeoutMs: 500 }),
    /browser timed out after 500ms while opening https:\/\/example\.com\//,
  )
  const profileDir = argValue(calls[0]!.args, '--user-data-dir=')
  assert.ok(profileDir !== undefined)
  assert.equal(existsSync(profileDir), false)
  await rm(tempRoot, { recursive: true, force: true })
})

test('4) 空 DOM 是失败，错误里带 stderr 摘要', async () => {
  const { provider, tempRoot, calls } = await boot({ result: { stdout: '  ', stderr: 'boom happened\n' } })
  await assert.rejects(
    () => provider.fetchPage('https://example.com/'),
    /browser returned no DOM for https:\/\/example\.com\/; browser stderr: boom happened/,
  )
  assert.equal(calls.length, 1)
  await rm(tempRoot, { recursive: true, force: true })
})

test('5) 非 http(s) URL 在启动浏览器之前被拒绝', async () => {
  const { provider, tempRoot, calls } = await boot({ result: { stdout: PAGE_HTML } })
  for (const raw of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com/x', 'nope']) {
    await assert.rejects(() => provider.fetchPage(raw), /unsupported protocol|invalid URL/)
    await assert.rejects(() => provider.screenshot(raw), /unsupported protocol|invalid URL/)
  }
  assert.equal(calls.length, 0)
  await rm(tempRoot, { recursive: true, force: true })
})

test('6) 截图参数与返回值', async () => {
  const shotPath = 'C:\\shots\\x.png'
  const { provider, tempRoot, calls } = await boot({
    exists: (path: string) => path === FAKE_EXE || path === shotPath,
  })
  const shot = await provider.screenshot('https://example.com/', { path: shotPath, width: 800, height: 600 })
  const call = calls[0]!
  assert.ok(call.args.includes('--screenshot=C:\\shots\\x.png'))
  assert.ok(call.args.includes('--window-size=800x600'))
  assert.ok(call.args.includes('--headless=new'))
  assert.ok(call.args.includes('--virtual-time-budget=3000'))
  assert.equal(call.args.at(-1), 'https://example.com/')
  assert.deepEqual(shot, { path: shotPath, width: 800, height: 600 })
  const profileDir = argValue(call.args, '--user-data-dir=')
  assert.ok(profileDir !== undefined)
  assert.equal(existsSync(profileDir), false)

  // 相对路径必须解析成绝对路径再交给浏览器：Chrome 的 cwd 不一定是 CLI 的 cwd。
  const relativeShot = await boot({ exists: (path: string) => path === FAKE_EXE || path.endsWith('relative.png') })
  const relative = await relativeShot.provider.screenshot('https://example.com/', { path: 'relative.png' })
  assert.equal(relative.path, resolve('relative.png'))
  assert.ok(relativeShot.calls[0]!.args.includes(`--screenshot=${resolve('relative.png')}`))
  await rm(relativeShot.tempRoot, { recursive: true, force: true })
  await rm(tempRoot, { recursive: true, force: true })
})

test('7) 截图没有落盘是失败', async () => {
  const recorder = recording()
  const tempRoot = await mkdtemp(join(tmpdir(), 'harness-browser-local-'))
  const provider = new LocalBrowserProvider({
    executablePath: FAKE_EXE,
    exists: (path) => path === FAKE_EXE,
    tempRoot,
    run: recorder.run,
  })
  await assert.rejects(
    () => provider.screenshot('https://example.com/', { path: 'C:\\shots\\missing.png' }),
    /browser did not write a screenshot to C:\\shots\\missing\.png/,
  )
  await rm(tempRoot, { recursive: true, force: true })
})

test('8) 可执行文件解析顺序：显式配置优先，其次平台常见路径', async () => {
  assert.equal(findBrowserExecutable({ executablePath: 'C:\\x\\edge.exe', env: {}, exists: () => true }), 'C:\\x\\edge.exe')
  // 显式配置优先于 BROWSER_PATH，即使它不存在：写错路径时要报那个路径。
  assert.equal(
    findBrowserExecutable({
      executablePath: 'C:\\missing.exe',
      env: { BROWSER_PATH: 'C:\\env\\chrome.exe' },
      exists: (path) => path === 'C:\\env\\chrome.exe',
    }),
    'C:\\missing.exe',
  )
  // BROWSER_PATH 优先于平台常见路径。
  assert.equal(
    findBrowserExecutable({
      env: { BROWSER_PATH: 'C:\\env\\chrome.exe' },
      exists: (path) => path === 'C:\\env\\chrome.exe',
    }),
    'C:\\env\\chrome.exe',
  )
  const winEnv = { ProgramFiles: 'C:\\PF', 'ProgramFiles(x86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\LAD' }
  const chrome = join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe')
  assert.equal(
    findBrowserExecutable({ env: winEnv, platform: 'win32', exists: (path) => path === chrome }),
    chrome,
  )
  assert.equal(
    findBrowserExecutable({ env: {}, platform: 'linux', exists: (path) => path === '/usr/bin/chromium' }),
    '/usr/bin/chromium',
  )
  assert.equal(findBrowserExecutable({ env: {}, platform: 'linux', exists: () => false }), undefined)
})

test('9) 找不到浏览器时抛 BROWSER_NOT_FOUND，消息给出三条出路', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'harness-browser-local-'))
  const recorder = recording({ stdout: PAGE_HTML })
  const provider = new LocalBrowserProvider({
    env: {},
    platform: 'linux',
    exists: () => false,
    tempRoot,
    run: recorder.run,
  })
  await assert.rejects(
    () => provider.fetchPage('https://example.com/'),
    /no Edge or Chrome executable was found; install Microsoft Edge or Google Chrome, set BROWSER_PATH to the browser executable, or pass executablePath/,
  )
  await assert.rejects(() => provider.screenshot('https://example.com/'), /no Edge or Chrome executable was found/)
  // 找不到可执行文件时不该启动任何进程。
  assert.equal(recorder.calls.length, 0)

  // 显式配置了一个不存在的路径：报那个路径，不悄悄换成别的浏览器。
  const configured = new LocalBrowserProvider({
    executablePath: FAKE_EXE,
    exists: () => false,
    tempRoot,
    run: recorder.run,
  })
  await assert.rejects(
    () => configured.fetchPage('https://example.com/'),
    /configured browser executable "C:\\fake\\msedge\.exe" does not exist/,
  )
  await rm(tempRoot, { recursive: true, force: true })
})

test('10) 可选：真实 headless 浏览器打开本地页面（HARNESS_BROWSER_E2E=1 且本机有浏览器时运行）', {
  skip: process.env.HARNESS_BROWSER_E2E !== '1',
}, async (t) => {
  const executable = findBrowserExecutable()
  if (executable === undefined) {
    t.skip('no Edge or Chrome executable found')
    return
  }
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end('<html><head><title>Harness Browser Probe</title></head><body><h1>Hello from headless</h1></body></html>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  const tempRoot = await mkdtemp(join(tmpdir(), 'harness-browser-real-'))
  try {
    const provider = new LocalBrowserProvider({ tempRoot, waitMs: 1000, timeoutMs: 60_000 })
    const page = await provider.fetchPage(`http://127.0.0.1:${port}/`)
    assert.equal(page.title, 'Harness Browser Probe')
    assert.match(page.text, /Hello from headless/)
    const shot = await provider.screenshot(`http://127.0.0.1:${port}/`, {
      path: join(tempRoot, 'probe.png'),
      width: 320,
      height: 200,
    })
    assert.equal(shot.width, 320)
    assert.equal(existsSync(shot.path), true)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(tempRoot, { recursive: true, force: true })
  }
})
