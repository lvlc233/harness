/**
 * 事件触发宿主插件。
 *
 * 每个 trigger 用 setInterval 轮询一个普通文件的 mtimeMs 与 size；检测到变化后，
 * 在 2 秒去抖窗口结束时向创建它的会话投递 `{ content: prompt, source: 'trigger' }`。
 * 触发器按会话落盘在 `<home>/triggers/<sessionId>.json`，重启后自动恢复；投递按
 * 会话 id 找当前活着的 agent，不绑死重启前的 agent id。
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 去抖窗口：检测到变化后等 2 秒，期间再有变化就重新计时，只投递一次。 */
const DEBOUNCE_MS = 2000
/** pollSeconds 的缺省值与允许范围。 */
const POLL_DEFAULT_SECONDS = 1
const POLL_MIN_SECONDS = 0.2
const POLL_MAX_SECONDS = 60

const CREATE_KEYS = ['path', 'prompt', 'pollSeconds']
const CANCEL_KEYS = ['id']

/** 把任意抛出物转成可写入 lastError / 工具结果的文本。 */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 构造带工具名前缀的失败结果。 */
function fail(tool, message) {
  return { content: tool + ': ' + message, isError: true }
}

/**
 * 校验入参是对象且只含 allowed 列出的字段；additionalProperties false 的语义。
 * @param tool - 工具名，用于报错。
 * @param input - 工具入参。
 * @param allowed - 允许的字段名。
 * @returns 原入参，收窄为可索引对象。
 */
function parseInput(tool, input, allowed) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error(tool + ' 的入参必须是对象')
  }
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new Error(tool + ' 不接受字段 ' + JSON.stringify(key))
  }
  return input
}

/** 按 agentId 向宿主取 handle；取不到时给出明确错误文本，不返回 undefined。 */
function resolveHandle(agents, agentId) {
  if (agents === undefined || agents === null || typeof agents.handleOf !== 'function') {
    return { error: 'ctx.agents.handleOf 不可用：宿主没有提供按 agentId 取 handle 的能力' }
  }
  let handle
  try {
    handle = agents.handleOf(agentId)
  } catch (error) {
    return { error: 'ctx.agents.handleOf(' + JSON.stringify(agentId) + ') 抛错：' + errorText(error) }
  }
  if (handle === undefined || handle === null) {
    return { error: '找不到 agent ' + JSON.stringify(agentId) + ' 的 handle' }
  }
  if (typeof handle.send !== 'function') {
    return { error: 'agent ' + JSON.stringify(agentId) + ' 的 handle 没有 send 方法' }
  }
  return { handle }
}

/**
 * 安装插件：声明三个工具并启动触发表，按会话恢复落盘的触发器。
 * @param ctx - 宿主 context（需要 ctx.tools；发消息时用 ctx.agents.handleOf）。
 * @param api - 插件 API；api.home 是 harness home，用于持久化触发器。
 * @returns disposer：移除三个工具声明并清掉所有定时器；可重复调用。
 */
export function apply(ctx, api) {
  /** id → trigger；插入顺序即创建顺序，输出前再按 id 排序。 */
  const triggers = new Map()
  let nextId = 1
  const home = typeof api?.home === 'string' && api.home !== '' ? api.home : undefined
  const restoredSessions = new Set()
  let restoreTimer = null

  /** 某会话的 rel 文件路径；会话 id 只保留安全字符。 */
  function sessionFile(sessionId) {
    const safe = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_')
    return join(home, 'triggers', safe + '.json')
  }

  /** 写盘当前内存里属于该会话的触发器；失败返回错误文本。 */
  function persist(sessionId) {
    if (home === undefined) return ''
    if (typeof sessionId !== 'string' || sessionId === '') return 'trigger 没有绑定会话，不能持久化'
    try {
      const file = sessionFile(sessionId)
      mkdirSync(join(home, 'triggers'), { recursive: true })
      const rows = Array.from(triggers.values())
        .filter((trigger) => trigger.sessionId === sessionId)
        .map((trigger) => ({
          id: trigger.id,
          path: trigger.path,
          prompt: trigger.prompt,
          sessionId: trigger.sessionId,
          pollSeconds: trigger.pollSeconds,
          mtimeMs: trigger.mtimeMs,
          size: trigger.size,
          firedCount: trigger.firedCount,
          lastFiredAt: trigger.lastFiredAt,
          lastError: trigger.lastError,
        }))
      const temp = file + '.tmp-' + process.pid
      writeFileSync(temp, JSON.stringify({ version: 1, triggers: rows }, null, 2), 'utf8')
      renameSync(temp, file)
      return ''
    } catch (error) {
      return errorText(error)
    }
  }

  /** 清掉单个 trigger 的轮询定时器与尚未到点的去抖定时器。 */
  function stopTimer(trigger) {
    clearInterval(trigger.timer)
    trigger.timer = null
    if (trigger.debounceTimer !== null) {
      clearTimeout(trigger.debounceTimer)
      trigger.debounceTimer = null
    }
  }

  /** 清空所有 trigger 与定时器。 */
  function stopAll() {
    for (const trigger of triggers.values()) stopTimer(trigger)
    triggers.clear()
  }

  /** 给一个 trigger 挂上轮询定时器；恢复与新建共用。 */
  function bindPoll(trigger) {
    stopTimer(trigger)
    trigger.timer = setInterval(() => {
      try {
        poll(trigger)
      } catch (error) {
        trigger.lastError = 'poll: ' + errorText(error)
      }
    }, trigger.pollSeconds * 1000)
  }

  /**
   * 找这个 trigger 现在该投递给哪个 agent：优先按会话 id 找活着的 agent，
   * 重启后旧 agentId 已失效时仍能对上；找不到再退回创建时的 agentId。
   */
  function resolveLiveHandle(trigger) {
    if (trigger.sessionId !== '') {
      const live = ctx.agents.list().find((agent) => agent.sessionId === trigger.sessionId)
      if (live !== undefined) {
        const found = resolveHandle(ctx.agents, live.id)
        if (found.error === undefined) {
          trigger.agentId = live.id
          return found
        }
      }
    }
    return resolveHandle(ctx.agents, trigger.agentId)
  }

  /** 把一次触发尝试送到会话；成功清 lastError，失败写入 lastError。 */
  function fire(trigger) {
    trigger.firedCount += 1
    trigger.lastFiredAt = new Date().toISOString()
    const found = resolveLiveHandle(trigger)
    if (found.error !== undefined) {
      trigger.lastError = found.error
      persist(trigger.sessionId)
      return
    }
    try {
      found.handle.send({ content: trigger.prompt, source: 'trigger' })
    } catch (error) {
      trigger.lastError = 'send: ' + errorText(error)
      persist(trigger.sessionId)
      return
    }
    trigger.lastError = null
    const persistError = persist(trigger.sessionId)
    if (persistError !== '') trigger.lastError = 'persist: ' + persistError
  }

  /** 排在 2 秒去抖窗口末尾投递一次；窗口内再次调用会重新计时。 */
  function armDebounce(trigger) {
    if (trigger.debounceTimer !== null) clearTimeout(trigger.debounceTimer)
    trigger.debounceTimer = setTimeout(() => {
      trigger.debounceTimer = null
      try {
        fire(trigger)
      } catch (error) {
        trigger.lastError = 'fire: ' + errorText(error)
      }
    }, DEBOUNCE_MS)
  }

  /** 轮询一次：stat 失败或不再是普通文件只记 lastError；变化时更新基线并进去抖。 */
  function poll(trigger) {
    let stats
    try {
      stats = statSync(trigger.path)
    } catch (error) {
      trigger.lastError = 'poll: ' + errorText(error)
      return
    }
    if (!stats.isFile()) {
      trigger.lastError = 'poll: ' + trigger.path + ' 不再是普通文件'
      return
    }
    if (stats.mtimeMs === trigger.mtimeMs && stats.size === trigger.size) return
    // 先更新基线：同一次变化不会在后续轮询里被重复看到；去抖窗口内后续变化会再次更新基线。
    trigger.mtimeMs = stats.mtimeMs
    trigger.size = stats.size
    armDebounce(trigger)
  }

  /** trigger_create 的实现。 */
  function createTrigger(input, context) {
    const tool = 'trigger_create'
    let args
    let absPath
    let stats
    let pollSeconds
    let agentId
    let sessionId
    try {
      args = parseInput(tool, input, CREATE_KEYS)
      if (typeof args.path !== 'string' || args.path.trim() === '') throw new Error('path 必须是非空字符串')
      if (typeof args.prompt !== 'string' || args.prompt.trim() === '') throw new Error('prompt 必须是非空字符串')
      pollSeconds = POLL_DEFAULT_SECONDS
      if (args.pollSeconds !== undefined) {
        if (typeof args.pollSeconds !== 'number' || !Number.isFinite(args.pollSeconds)) {
          throw new Error('pollSeconds 必须是数字')
        }
        if (args.pollSeconds < POLL_MIN_SECONDS || args.pollSeconds > POLL_MAX_SECONDS) {
          throw new Error('pollSeconds 超出范围：允许 ' + POLL_MIN_SECONDS + '–' + POLL_MAX_SECONDS + '，收到 ' + args.pollSeconds)
        }
        pollSeconds = args.pollSeconds
      }
      const cwd = typeof context?.cwd === 'string' && context.cwd !== '' ? context.cwd : process.cwd()
      absPath = resolve(cwd, args.path)
      try {
        stats = statSync(absPath)
      } catch (error) {
        throw new Error(errorText(error))
      }
      if (!stats.isFile()) throw new Error(absPath + ' 不是普通文件')
    } catch (error) {
      return fail(tool, errorText(error))
    }

    try {
      agentId = context?.agent?.id
      if (typeof agentId !== 'string' || agentId === '') throw new Error('拿不到调用方 agent：context.agent.id 为空')
      sessionId = typeof context?.agent?.sessionId === 'string' ? context.agent.sessionId : ''
      if (home !== undefined && sessionId === '') throw new Error('调用方 agent 没有会话 id，不能持久化触发器')
    } catch (error) {
      return fail(tool, errorText(error))
    }
    const found = resolveHandle(ctx.agents, agentId)
    if (found.error !== undefined) return fail(tool, found.error)
    if (home !== undefined && sessionId !== '') restoreSession(sessionId)

    try {
      const id = 'trigger-' + String(nextId).padStart(4, '0')
      nextId += 1
      const trigger = {
        id,
        path: absPath,
        prompt: args.prompt,
        agentId,
        sessionId,
        pollSeconds,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        timer: null,
        debounceTimer: null,
        firedCount: 0,
        lastFiredAt: null,
        lastError: null,
      }
      triggers.set(id, trigger)
      bindPoll(trigger)
      const persistError = persist(sessionId)
      if (persistError !== '') {
        stopTimer(trigger)
        triggers.delete(id)
        return fail(tool, '触发器落盘失败：' + persistError)
      }
      return { content: JSON.stringify({ id, path: absPath, prompt: args.prompt, agentId }, null, 2) }
    } catch (error) {
      return fail(tool, errorText(error))
    }
  }

  let restoreError = ''

  /** 当前所有触发器快照：工具、记录视图与守护状态读同一份。 */
  function snapshot() {
    return Array.from(triggers.values())
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((trigger) => ({
        id: trigger.id,
        path: trigger.path,
        prompt: trigger.prompt,
        agentId: trigger.agentId,
        sessionId: trigger.sessionId,
        pollSeconds: trigger.pollSeconds,
        lastFiredAt: trigger.lastFiredAt,
        lastError: trigger.lastError,
        firedCount: trigger.firedCount,
      }))
  }

  /** 从落盘文件恢复一个会话的触发器。读坏或形状非法记为 restoreError。 */
  function restoreSession(sessionId) {
    if (home === undefined || restoredSessions.has(sessionId)) return
    restoredSessions.add(sessionId)
    let raw
    try {
      raw = readFileSync(sessionFile(sessionId), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return
      restoreError = '读取触发器文件失败：' + errorText(error)
      return
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
      if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.triggers)) {
        throw new Error('文件缺少 triggers 数组')
      }
    } catch (error) {
      restoreError = '触发器文件解析失败：' + errorText(error)
      return
    }
    for (const row of parsed.triggers) {
      try {
        if (row === null || typeof row !== 'object') throw new Error('行不是对象')
        if (typeof row.id !== 'string' || row.id === '') throw new Error('id 非法')
        if (typeof row.path !== 'string' || row.path === '') throw new Error('path 非法')
        if (typeof row.prompt !== 'string' || row.prompt === '') throw new Error('prompt 非法')
        const pollSeconds = typeof row.pollSeconds === 'number' && row.pollSeconds >= POLL_MIN_SECONDS && row.pollSeconds <= POLL_MAX_SECONDS
          ? row.pollSeconds
          : POLL_DEFAULT_SECONDS
        const trigger = {
          id: row.id,
          path: row.path,
          prompt: row.prompt,
          agentId: typeof row.agentId === 'string' ? row.agentId : '',
          sessionId,
          pollSeconds,
          mtimeMs: typeof row.mtimeMs === 'number' ? row.mtimeMs : 0,
          size: typeof row.size === 'number' ? row.size : 0,
          timer: null,
          debounceTimer: null,
          firedCount: typeof row.firedCount === 'number' ? row.firedCount : 0,
          lastFiredAt: typeof row.lastFiredAt === 'string' ? row.lastFiredAt : null,
          lastError: typeof row.lastError === 'string' ? row.lastError : null,
        }
        if (triggers.has(trigger.id)) throw new Error('重复 id ' + trigger.id)
        const numeric = Number.parseInt(trigger.id.replace(/^trigger-/, ''), 10)
        if (Number.isFinite(numeric) && numeric >= nextId) nextId = numeric + 1
        triggers.set(trigger.id, trigger)
        bindPoll(trigger)
      } catch (error) {
        restoreError = '恢复 trigger 失败：' + errorText(error)
      }
    }
  }

  /** trigger_list 的实现。 */
  function listTriggers(input) {
    const tool = 'trigger_list'
    try {
      if (input !== undefined) parseInput(tool, input, [])
    } catch (error) {
      return fail(tool, errorText(error))
    }
    const rows = snapshot()
    if (rows.length === 0) return { content: '(no triggers)' }
    return { content: JSON.stringify(rows, null, 2) }
  }

  /** trigger_cancel 的实现。 */
  function cancelTrigger(input) {
    const tool = 'trigger_cancel'
    let args
    try {
      args = parseInput(tool, input, CANCEL_KEYS)
      if (typeof args.id !== 'string' || args.id === '') throw new Error('id 必须是非空字符串')
    } catch (error) {
      return fail(tool, errorText(error))
    }
    const trigger = triggers.get(args.id)
    if (trigger === undefined) return fail(tool, '没有这个 trigger：' + JSON.stringify(args.id))
    stopTimer(trigger)
    triggers.delete(trigger.id)
    const persistError = persist(trigger.sessionId)
    if (persistError !== '') return fail(tool, '已移除但写盘失败：' + persistError)
    return { content: JSON.stringify({ id: trigger.id, cancelled: true }) }
  }

  const removers = [
    ctx.tools.declare({
      name: 'trigger_create',
      description: '监听一个文件：mtimeMs 或 size 变化后（2 秒去抖）向当前会话投递一条 prompt 唤醒自己。path 相对当前工作目录，文件必须存在且是普通文件。只在当前 harness 进程活着时有效，重启丢失。返回 id、path、prompt、agentId。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '要监听的文件路径，相对当前工作目录' },
          prompt: { type: 'string', description: '文件变化后投递给当前会话的消息，非空' },
          pollSeconds: { type: 'number', minimum: POLL_MIN_SECONDS, maximum: POLL_MAX_SECONDS, description: '轮询间隔秒数，缺省 1' },
        },
        required: ['path', 'prompt'],
        additionalProperties: false,
      },
      execute(input, context) {
        return createTrigger(input, context)
      },
    }),
    ctx.tools.declare({
      name: 'trigger_list',
      description: '列出当前进程里的所有文件触发，按 id 排序：id、path、prompt、agentId、lastFiredAt、lastError、firedCount。firedCount 是触发尝试次数（含发送失败），lastError 为 null 表示最近一次成功。没有触发时返回 (no triggers)。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      execute(input) {
        return listTriggers(input)
      },
    }),
    ctx.tools.declare({
      name: 'trigger_cancel',
      description: '按 id 取消一个文件触发：清掉定时器并移除。找不到 id 报错。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'trigger_create 或 trigger_list 返回的 id' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      execute(input) {
        return cancelTrigger(input)
      },
    }),
  ]

  // 只读投影：UI 表面与守护状态都读这一份快照，不再存第二份状态。
  if (ctx.recordViews !== undefined) {
    ctx.effect(
      () => ctx.recordViews.register('triggers', () => ({ triggers: snapshot(), restoreError })),
      'triggers: record view',
    )
  }
  const present = typeof ctx.get === 'function' ? ctx.get('present') : undefined
  if (present !== undefined) {
    ctx.effect(
      () => present.registerOwner({
        state: 'plugin:triggers',
        title: '守护触发器',
        forms: ['inline', 'focused'],
        lifetime: 'session',
        inspect: () => triggers.size === 0
          ? { hasContent: false }
          : { hasContent: true, detail: `${triggers.size} 个触发器在等事件` },
        ambient: () => triggers.size === 0
          ? '守护：没有触发器'
          : `守护：${triggers.size} 个触发器在等事件`,
      }),
      'triggers: present owner',
    )
  }

  // 重启恢复：等主 agent 建好并带上 sessionId 后，读那个会话的触发器文件。
  // 只恢复一次；恢复失败写进 restoreError，由触发器表面读出来。
  if (home !== undefined) {
    const attemptRestore = () => {
      const agent = ctx.agents.list().find((item) => typeof item.sessionId === 'string' && item.sessionId !== '')
      if (agent === undefined) {
        restoreTimer = setTimeout(attemptRestore, 50)
        return
      }
      restoreSession(agent.sessionId)
    }
    restoreTimer = setTimeout(attemptRestore, 0)
  }

  let disposed = false
  /** 插件卸载：移除工具声明并清掉全部定时器。ctx 释放与插件 host 调用走同一份，只执行一次。 */
  const dispose = () => {
    if (disposed) return
    disposed = true
    if (restoreTimer !== null) {
      clearTimeout(restoreTimer)
      restoreTimer = null
    }
    for (const remove of removers) remove()
    stopAll()
  }
  ctx.effect(() => dispose, 'triggers: tool declarations and poll timers')
  return dispose
}
