/**
 * 平行试衣间：同一句 prompt，用三套 模式 × 模型 在各自独立的临时会话里并排跑。
 *
 * 只走宿主真实端点：
 *   GET  /api/modes            → 模式下拉
 *   GET  /api/models           → 模型下拉（留空 = 不覆盖会话选择）
 *   POST /api/session          → 每列一个临时会话 { sessionId }
 *   POST /api/session/model    → 选了模型才调用，x-session-id 指定会话
 *   POST /api/chat             → 发 prompt，读 SSE（input / delta / error / done / approval …）
 *
 * 没有示例回答、没有估算用量：宿主没返回的字段在界面上写「暂无」。
 */

const COLUMN_COUNT = 3
const COLUMN_TAGS = ['A', 'B', 'C']

/** 插件页与 Studio 同源；带 token 打开工作台时宿主的所有请求都要附 Bearer。 */
function authHeaders(extra) {
  const headers = { ...(extra ?? {}) }
  const token = new URLSearchParams(window.location.search).get('token')
  if (token !== null && token !== '') headers.Authorization = 'Bearer ' + token
  return headers
}

function describe(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 把失败响应读成「HTTP 状态 + 宿主原文」；没有原文时只写状态。 */
async function errorOfResponse(response) {
  let detail = ''
  const type = response.headers.get('content-type') ?? ''
  if (type.includes('application/json')) {
    const body = await response.json().catch((error) => {
      console.warn('[harness-compare] 错误响应不是合法 JSON', error)
      return null
    })
    if (body !== null && typeof body === 'object' && typeof body.error === 'string') detail = body.error
  } else {
    const text = await response.text().catch((error) => {
      console.warn('[harness-compare] 读取错误响应正文失败', error)
      return ''
    })
    detail = text.trim()
  }
  if (response.status === 401) {
    return detail === ''
      ? 'HTTP 401：鉴权失败，请通过带 token 的地址打开工作台。'
      : 'HTTP 401：' + detail + '（请通过带 token 的地址打开工作台）'
  }
  return detail === '' ? 'HTTP ' + response.status : 'HTTP ' + response.status + '：' + detail
}

async function readJson(response) {
  if (!response.ok) throw new Error(await errorOfResponse(response))
  return await response.json()
}

/** POST /api/session：新建会话，并要宿主给每列准备独立工作区副本。 */
async function createSession(mode, signal) {
  const body = JSON.stringify({
    ...(mode === '' ? {} : { mode }),
    workspace: 'isolated',
  })
  const response = await fetch('/api/session', {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body,
    cache: 'no-store',
    signal,
  })
  const created = await readJson(response)
  if (created === null || typeof created.sessionId !== 'string' || created.sessionId === '') {
    throw new Error('POST /api/session 没有返回 sessionId。')
  }
  return created.sessionId
}

/** GET /api/session：当前宿主 active 的会话 id；没有活跃会话时返回 null。 */
async function readActiveSession(signal) {
  const response = await fetch('/api/session', { headers: authHeaders(), cache: 'no-store', signal })
  if (!response.ok) return null
  const body = await response.json()
  return body !== null && typeof body.sessionId === 'string' && body.sessionId !== '' ? body.sessionId : null
}

/** 把宿主 active 切回原会话；切回失败抛出原文，不假装成功。 */
async function switchActiveSession(sessionId) {
  const response = await fetch('/api/session', {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ sessionId }),
    cache: 'no-store',
  })
  if (!response.ok) throw new Error(await errorOfResponse(response))
}

/** POST /api/session/delete：删一个非 active 会话；失败返回宿主原文。 */
async function deleteSessionById(sessionId) {
  const response = await fetch('/api/session/delete', {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ sessionId }),
    cache: 'no-store',
  })
  if (!response.ok) throw new Error(await errorOfResponse(response))
}

/** POST /api/session/model：切的是 x-session-id 指定的那个会话。 */
async function applySessionModel(sessionId, model, signal) {
  const response = await fetch('/api/session/model', {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json', 'x-session-id': sessionId }),
    body: JSON.stringify({ provider: model.provider, model: model.model }),
    cache: 'no-store',
    signal,
  })
  const applied = await readJson(response)
  if (applied === null || typeof applied.selection !== 'object' || applied.selection === null) {
    throw new Error('POST /api/session/model 没有返回生效的模型选择。')
  }
  return applied.selection
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * 从事件载荷里读用量。当前宿主 /api/chat 不发 usage 帧，所以通常为 null；
 * 将来出现 usage 事件或 done 里带 usage 时，按真实字段展示，不估算。
 */
function parseUsage(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const nested = raw.usage
  const value = nested !== null && typeof nested === 'object' ? nested : raw
  const inputTokens = finiteNumber(value.inputTokens !== undefined ? value.inputTokens : value.input)
  const outputTokens = finiteNumber(value.outputTokens !== undefined ? value.outputTokens : value.output)
  const totalTokens = finiteNumber(value.totalTokens !== undefined ? value.totalTokens : value.total)
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null
  return { inputTokens, outputTokens, totalTokens }
}

/**
 * 读 POST /api/chat 的 SSE 流。
 * 返回应收到的文本、错误原文、用量与是否见到 done；四个回调用于边到边更新界面。
 */
async function readChatStream(response, handlers) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  const errors = []
  let usage = null
  let sawDone = false

  const applyEvent = (name, payload) => {
    if (name === 'delta') {
      const piece = typeof payload.text === 'string' ? payload.text : ''
      if (piece === '') return
      text += piece
      handlers.onDelta(piece)
      return
    }
    if (name === 'error') {
      const message = typeof payload.message === 'string' && payload.message !== ''
        ? payload.message
        : '运行出错。'
      // 宿主可能对同一次失败在监听器与 whenIdle 各报一次；连续重复只留一条。
      if (errors[errors.length - 1] === message) return
      errors.push(message)
      handlers.onError(message)
      return
    }
    if (name === 'usage') {
      const next = parseUsage(payload)
      if (next !== null) {
        usage = next
        handlers.onUsage(next)
      }
      return
    }
    if (name === 'done') {
      sawDone = true
      const next = parseUsage(payload)
      if (next !== null) {
        usage = next
        handlers.onUsage(next)
      }
      return
    }
    if (name === 'approval') {
      const command = typeof payload.command === 'string' && payload.command !== ''
        ? payload.command
        : '宿主没有给出命令原文'
      handlers.onApproval(command)
    }
  }

  const consumeFrame = (frame) => {
    let name = 'message'
    const dataLines = []
    for (const rawLine of frame.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
      if (line === '' || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') name = value
      else if (field === 'data') dataLines.push(value)
    }
    if (dataLines.length === 0) return
    let payload
    try {
      payload = JSON.parse(dataLines.join('\n'))
    } catch (error) {
      throw new Error('无法解析 ' + name + ' 事件的 data：' + describe(error))
    }
    if (payload === null || typeof payload !== 'object') {
      throw new Error(name + ' 事件的 data 不是对象。')
    }
    applyEvent(name, payload)
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let match = /\r?\n\r?\n/.exec(buffer)
      while (match !== null) {
        const frame = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        consumeFrame(frame)
        match = /\r?\n\r?\n/.exec(buffer)
      }
    }
    buffer += decoder.decode()
    if (buffer.trim() !== '') consumeFrame(buffer)
  } finally {
    // 解析抛错或中途退出时也要关掉连接，宿主侧的 onClose 会把这一轮取消。
    await reader.cancel().catch((error) => {
      // 主动中止时读取器也以 AbortError 收尾，这是停止路径的正常结果。
      if (error instanceof Error && error.name === 'AbortError') return
      console.warn('[harness-compare] 关闭事件流读取失败', error)
    })
    reader.releaseLock()
  }

  return { text, errors, usage, sawDone }
}

/**
 * 从会话真实历史里读最近一轮的 token 用量（/api/history 的 turn 摘要）。
 * 摘要没有用量字段时返回 null，不估算；读取失败直接抛，由调用方标到该列。
 */
async function readTurnUsage(sessionId, signal) {
  const response = await fetch('/api/history', {
    headers: authHeaders({ 'x-session-id': sessionId }),
    cache: 'no-store',
    signal,
  })
  if (!response.ok) throw new Error(await errorOfResponse(response))
  const body = await response.json()
  if (body === null || typeof body !== 'object' || !Array.isArray(body.turns)) {
    throw new Error('GET /api/history 没有返回 turns 数组。')
  }
  for (let index = body.turns.length - 1; index >= 0; index -= 1) {
    const turn = body.turns[index]
    const inputTokens = finiteNumber(turn?.inputTokens)
    const outputTokens = finiteNumber(turn?.outputTokens)
    if (inputTokens === null && outputTokens === null) continue
    return {
      inputTokens,
      outputTokens,
      totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
    }
  }
  return null
}

function emptyDrafts() {
  return Array.from({ length: COLUMN_COUNT }, () => ({ mode: '', model: null }))
}

function emptyColumn() {
  return {
    status: 'idle',
    text: '',
    errors: [],
    usage: null,
    durationMs: null,
    startedAt: null,
    sessionId: '',
    approval: '',
    runMode: '',
    runModel: '',
    usageError: '',
  }
}

function emptyColumns() {
  return Array.from({ length: COLUMN_COUNT }, () => emptyColumn())
}

function fmtInt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '暂无'
}

function fmtDuration(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '暂无'
  if (value < 1000) return Math.round(value) + 'ms'
  return (value / 1000).toFixed(1) + 's'
}

function fmtUsage(usage) {
  if (usage === null) return '暂无'
  const parts = []
  if (usage.inputTokens !== null) parts.push('输入 ' + fmtInt(usage.inputTokens))
  if (usage.outputTokens !== null) parts.push('输出 ' + fmtInt(usage.outputTokens))
  if (usage.totalTokens !== null) parts.push('合计 ' + fmtInt(usage.totalTokens))
  return parts.length === 0 ? '暂无' : parts.join(' · ') + ' tok'
}

const STATUS_LABELS = {
  starting: '准备中',
  running: '运行中',
  done: '完成',
  error: '出错',
  stopped: '已中止',
}

function shortId(id) {
  return id.length > 18 ? id.slice(0, 8) + '…' + id.slice(-6) : id
}

export default function apply(api) {
  const { React, h } = api
  const { useCallback, useEffect, useMemo, useState } = React

  // 表面关闭后仍保留的对比状态：只在页面刷新或插件热替换时清空。
  // 关闭表面不中止在飞请求，结果继续写进这里，重新打开时原样看到。
  const kept = new Map()
  function boxOf(key, initial) {
    if (kept.has(key)) return kept.get(key)
    let value = initial()
    const listeners = new Set()
    const box = {
      get: () => value,
      set: (next) => {
        value = typeof next === 'function' ? next(value) : next
        for (const listener of listeners) listener()
      },
      subscribe: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
    kept.set(key, box)
    return box
  }
  function useKept(key, initial) {
    const box = boxOf(key, initial)
    const [, force] = useState(0)
    const subscribe = useCallback(() => box.subscribe(() => force((value) => value + 1)), [box])
    useEffect(() => {
      force((value) => value + 1)
      return subscribe()
    }, [subscribe])
    return [box.get(), box.set]
  }
  // 运行代数与中止句柄放在组件外：卸载不丢，重开仍能对上同一轮。
  const runtime = { seq: 0, controller: null, previousActiveId: null }

  function CompareView() {
    const [prompt, setPrompt] = useKept('prompt', () => '')
    const [drafts, setDrafts] = useKept('drafts', emptyDrafts)
    const [cols, setCols] = useKept('cols', emptyColumns)
    const [running, setRunning] = useKept('running', () => false)
    const [notice, setNotice] = useKept('notice', () => '')
    const [clock, setClock] = useState(0)
    const [modes, setModes] = useState(null)
    const [modesError, setModesError] = useState(null)
    const [catalog, setCatalog] = useState(null)
    const [modelsError, setModelsError] = useState(null)
    const [dataNonce, setDataNonce] = useState(0)

    const modesLoading = modes === null && modesError === null
    const modelsLoading = catalog === null && modelsError === null

    // 两个目录互不依赖：各自成败、各自重试，一个失败不拖住另一个。
    useEffect(() => {
      const controller = new AbortController()
      let alive = true
      setModesError(null)
      setModelsError(null)

      fetch('/api/modes', { headers: authHeaders(), cache: 'no-store', signal: controller.signal })
        .then((response) => readJson(response))
        .then((body) => {
          if (!alive) return
          if (body === null || !Array.isArray(body.modes)) {
            throw new Error('GET /api/modes 没有返回 modes 数组。')
          }
          const rows = []
          for (const item of body.modes) {
            if (item === null || typeof item !== 'object' || typeof item.id !== 'string' || item.id === '') {
              throw new Error('GET /api/modes 返回了缺少 id 的模式行。')
            }
            rows.push({
              id: item.id,
              description: typeof item.description === 'string' ? item.description : '',
              routable: item.routable !== false,
            })
          }
          setModes(rows)
          // 目录一到，三列各领一个真实模式（模式少于三列时循环）；用户之后可改选。
          setDrafts((previous) => previous.map((draft, index) => (
            draft.mode === '' && rows.length > 0
              ? { ...draft, mode: rows[index % rows.length].id }
              : draft
          )))
        })
        .catch((error) => {
          if (!alive || controller.signal.aborted) return
          setModesError(describe(error))
        })

      fetch('/api/models', { headers: authHeaders(), cache: 'no-store', signal: controller.signal })
        .then((response) => readJson(response))
        .then((body) => {
          if (!alive) return
          if (body === null || typeof body !== 'object') {
            throw new Error('GET /api/models 没有返回模型目录对象。')
          }
          setCatalog(body)
        })
        .catch((error) => {
          if (!alive || controller.signal.aborted) return
          setModelsError(describe(error))
        })

      return () => {
        alive = false
        controller.abort()
      }
    }, [dataNonce])

    // 运行中每 200ms 走一次表，只为了给「已用时」和耗时读数。
    useEffect(() => {
      if (!running) return undefined
      setClock(performance.now())
      const timer = window.setInterval(() => setClock(performance.now()), 200)
      return () => window.clearInterval(timer)
    }, [running])

    // 关闭表面只卸载组件，不中止在飞请求：运行状态与结果留在表面外，重开还在。

    const defaultModelLabel = useMemo(() => {
      const fallback = '默认（宿主默认）'
      if (catalog === null || catalog.default === null || typeof catalog.default !== 'object') return fallback
      const model = catalog.default.model
      return typeof model === 'string' && model !== '' ? '默认（' + model + '）' : fallback
    }, [catalog])

    /**
     * 模型下拉：优先列 /api/models 的 providers（端点 × 模型）；宿主没给 provider
     * 目录时退回 default + primaryRoutes 的真实路由项。每个选项都带自己的 provider。
     */
    const modelOptions = useMemo(() => {
      if (catalog === null) return []
      const options = []
      const seen = new Set()
      const add = (provider, model, label) => {
        const key = JSON.stringify([provider, model])
        if (seen.has(key)) return
        seen.add(key)
        options.push({ key, provider, model, label })
      }
      const providers = Array.isArray(catalog.providers) ? catalog.providers : []
      if (providers.length > 0) {
        for (const provider of providers) {
          if (provider === null || typeof provider !== 'object' || typeof provider.id !== 'string') continue
          const endpointLabel = typeof provider.label === 'string' && provider.label !== '' ? provider.label : provider.id
          const list = Array.isArray(provider.models) ? provider.models : []
          for (const model of list) {
            if (model === null || typeof model !== 'object' || typeof model.id !== 'string' || model.id === '') continue
            const modelLabel = typeof model.label === 'string' && model.label !== '' ? model.label : model.id
            const suffix = provider.configured === false ? '（端点未配置）' : ''
            add(provider.id, model.id, endpointLabel + ' · ' + modelLabel + suffix)
          }
        }
      } else {
        const routes = [catalog.default, ...(Array.isArray(catalog.primaryRoutes) ? catalog.primaryRoutes : [])]
        for (const entry of routes) {
          if (entry === null || typeof entry !== 'object') continue
          if (typeof entry.provider !== 'string' || entry.provider === '') continue
          if (typeof entry.model !== 'string' || entry.model === '') continue
          const name = typeof entry.name === 'string' && entry.name !== '' ? entry.name + ' · ' : ''
          add(entry.provider, entry.model, name + entry.model + ' · ' + entry.provider)
        }
      }
      return options
    }, [catalog])

    const selectMode = (index, value) => {
      setDrafts((previous) => previous.map((draft, i) => (i === index ? { ...draft, mode: value } : draft)))
    }

    const chooseModel = (index, key) => {
      setDrafts((previous) => previous.map((draft, i) => {
        if (i !== index) return draft
        if (key === '') return { ...draft, model: null }
        const option = modelOptions.find((entry) => entry.key === key)
        return option === undefined ? draft : { ...draft, model: option }
      }))
    }

    const runColumn = async (index, config, message, seq, signal) => {
      const update = (patch) => {
        if (seq !== runtime.seq) return
        setCols((previous) => previous.map((col, i) => {
          if (i !== index) return col
          return typeof patch === 'function' ? { ...col, ...patch(col) } : { ...col, ...patch }
        }))
      }
      let chatStart = null
      try {
        const sessionId = await createSession(config.mode, signal)
        update({ sessionId })
        if (runtime.previousActiveId !== null && runtime.previousActiveId !== sessionId) {
          try {
            await switchActiveSession(runtime.previousActiveId)
          } catch (error) {
            if (!signal.aborted) setNotice('切回原会话失败：' + describe(error))
          }
        }
        if (config.model !== null) await applySessionModel(sessionId, config.model, signal)
        chatStart = performance.now()
        update({ status: 'running', startedAt: chatStart })
        const response = await fetch('/api/chat', {
          method: 'POST',
          headers: authHeaders({ 'content-type': 'application/json', 'x-session-id': sessionId }),
          body: JSON.stringify({ message }),
          cache: 'no-store',
          signal,
        })
        if (!response.ok) throw new Error(await errorOfResponse(response))
        if (response.body === null) throw new Error('POST /api/chat 没有返回事件流。')
        const result = await readChatStream(response, {
          onDelta: (piece) => update((col) => ({ text: col.text + piece })),
          onError: (text) => update((col) => ({ errors: [...col.errors, text] })),
          onUsage: (next) => update({ usage: next }),
          onApproval: (command) => update({ approval: command }),
        })
        if (!result.sawDone) {
          const messageText = '事件流在没有 done 事件的情况下结束。'
          result.errors.push(messageText)
          update((col) => ({ errors: [...col.errors, messageText] }))
        }
        let usage = result.usage
        let usageError = ''
        if (usage === null) {
          try {
            usage = await readTurnUsage(sessionId, signal)
          } catch (error) {
            if (signal.aborted) return
            usageError = describe(error)
          }
        }
        update({
          status: result.errors.length > 0 ? 'error' : 'done',
          text: result.text,
          errors: result.errors,
          usage,
          usageError,
          approval: '',
          durationMs: Math.max(0, Math.round(performance.now() - chatStart)),
        })
      } catch (error) {
        // 主动中止（停止/清空/卸载）已由对应入口改了状态并递增 runRef，这里不覆盖。
        if (signal.aborted) return
        const messageText = describe(error)
        update((col) => ({
          status: 'error',
          approval: '',
          durationMs: chatStart === null ? null : Math.max(0, Math.round(performance.now() - chatStart)),
          errors: [...col.errors, messageText],
        }))
      }
    }

    const startRun = async () => {
      if (running) return
      const message = prompt.trim()
      if (message === '') return
      const snapshot = drafts.map((draft) => ({ mode: draft.mode, model: draft.model }))
      const seq = ++runtime.seq
      if (runtime.controller !== null) runtime.controller.abort()
      const controller = new AbortController()
      runtime.controller = controller
      setNotice('')
      try {
        runtime.previousActiveId = await readActiveSession(controller.signal)
      } catch (error) {
        runtime.previousActiveId = null
        if (!controller.signal.aborted) setNotice('读取原会话失败：' + describe(error))
      }
      setClock(performance.now())
      setRunning(true)
      setCols(snapshot.map((config) => ({
        ...emptyColumn(),
        status: 'starting',
        runMode: config.mode,
        runModel: config.model === null ? '' : config.model.label,
      })))
      await Promise.all(snapshot.map((config, index) => runColumn(index, config, message, seq, controller.signal)))
      if (seq === runtime.seq) {
        runtime.controller = null
        setRunning(false)
      }
    }

    const stopAll = () => {
      if (!running) return
      runtime.seq += 1
      const controller = runtime.controller
      runtime.controller = null
      if (controller !== null) controller.abort()
      const now = performance.now()
      setRunning(false)
      setCols((previous) => previous.map((col) => {
        if (col.status !== 'starting' && col.status !== 'running') return col
        return {
          ...col,
          status: 'stopped',
          approval: '',
          durationMs: col.startedAt === null ? null : Math.max(0, Math.round(now - col.startedAt)),
        }
      }))
    }

    const cleanupSessions = async () => {
      if (running) return
      const ids = [...new Set(cols.map((col) => col.sessionId).filter((id) => id !== ''))]
      if (ids.length === 0) return
      const failed = []
      const kept = new Set(ids)
      for (const id of ids) {
        try {
          await deleteSessionById(id)
          kept.delete(id)
        } catch (error) {
          failed.push(shortId(id) + '：' + describe(error))
        }
      }
      setCols((previous) => previous.map((col) => (
        kept.has(col.sessionId) ? col : { ...col, sessionId: '' }
      )))
      setNotice(failed.length > 0 ? '清理临时会话失败：' + failed.join('；') : '')
      if (failed.length === 0) {
        try {
          const activeNow = await readActiveSession()
          if (activeNow !== null && ids.includes(activeNow)) {
            // 清理后宿主 active 落在一个已被删的会话上时，切回开跑前的原会话。
            if (runtime.previousActiveId !== null) await switchActiveSession(runtime.previousActiveId)
          }
        } catch (error) {
          setNotice('清理成功，但切回原会话失败：' + describe(error))
        }
      }
    }

    const clearAll = () => {
      runtime.seq += 1
      const controller = runtime.controller
      runtime.controller = null
      if (controller !== null) controller.abort()
      setRunning(false)
      setCols(emptyColumns())
      setPrompt('')
      setNotice('')
    }

    const hasRun = cols.some((col) => col.status !== 'idle')

    const emptyArt = () => h('svg', {
      className: 'hc-empty-art',
      viewBox: '0 0 48 32',
      fill: 'none',
      'aria-hidden': true,
    },
      h('rect', { x: 3.5, y: 4.5, width: 17, height: 23, rx: 4, stroke: 'currentColor' }),
      h('rect', { x: 27.5, y: 4.5, width: 17, height: 23, rx: 4, stroke: 'currentColor', opacity: 0.45 }),
      h('path', { d: 'M8 11h8M8 15h5M32 11h8M32 15h5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', opacity: 0.6 }),
    )

    const renderColumn = (index) => {
      const draft = drafts[index]
      const col = cols[index]
      const active = col.status === 'starting' || col.status === 'running'
      const elapsed = active && col.startedAt !== null ? Math.max(0, clock - col.startedAt) : null
      const duration = active
        ? (elapsed === null ? null : elapsed)
        : col.durationMs

      let body
      if (col.status === 'idle') {
        body = h('div', { className: 'hc-empty' },
          emptyArt(),
          h('span', { className: 'hc-empty-title' }, '这一列还没跑'),
          h('span', { className: 'hc-empty-text' }, '点上方「并排跑」，这一列的回答会出现在这里。'),
        )
      } else {
        const text = col.text !== ''
          ? h('pre', { className: 'hc-answer' }, col.text)
          : (active
            ? h('p', { className: 'hc-waiting' }, '等待首个输出…')
            : h('p', { className: 'hc-none' }, '暂无'))
        body = h(React.Fragment, null,
          h('div', { className: 'hc-run-config' },
            '模式 ' + (col.runMode === '' ? '宿主默认' : col.runMode) +
            ' · 模型 ' + (col.runModel === '' ? '默认' : col.runModel)),
          h('div', { className: 'hc-status-line' },
            h('span', { className: 'hc-pill hc-pill-' + col.status },
              h('i', { className: 'hc-pill-dot', 'aria-hidden': true }),
              STATUS_LABELS[col.status]),
            elapsed === null ? null : h('span', { className: 'hc-elapsed' }, '已用时 ' + fmtDuration(elapsed)),
          ),
          text,
          active && col.approval !== ''
            ? h('p', { className: 'hc-approval' }, '等待宿主审批「' + col.approval + '」；本列不自动代答，可点「停止」。')
            : null,
          col.errors.length > 0
            ? h('div', { className: 'hc-errors' },
                col.errors.map((item, errorIndex) => h('div', { className: 'hc-error', role: 'alert', key: errorIndex },
                  h('span', { className: 'hc-error-label' }, '错误'),
                  item)))
            : null,
          h('div', { className: 'hc-meta' },
            h('div', { className: 'hc-meta-cell' },
              h('span', { className: 'hc-meta-label' }, '耗时'),
              h('span', { className: 'hc-meta-value' + (duration === null ? ' is-none' : '') },
                duration === null ? '暂无' : fmtDuration(duration))),
            h('div', { className: 'hc-meta-cell' },
              h('span', { className: 'hc-meta-label' }, '用量'),
              h('span', { className: 'hc-meta-value' + (col.usage === null ? ' is-none' : '') },
                fmtUsage(col.usage)),
              col.usageError !== ''
                ? h('span', { className: 'hc-meta-error' }, '用量读取失败：' + col.usageError)
                : null)),
          col.sessionId !== ''
            ? h('div', { className: 'hc-session', title: col.sessionId }, '会话 ' + shortId(col.sessionId))
            : null,
        )
      }

      return h('section', { className: 'hc-col', key: COLUMN_TAGS[index], 'data-hc-col': index },
        h('div', { className: 'hc-col-head' },
          h('span', { className: 'hc-tag' }, COLUMN_TAGS[index]),
          h('span', { className: 'hc-col-name' }, '第 ' + (index + 1) + ' 列')),
        h('div', { className: 'hc-fields' },
          h('label', { className: 'hc-field' },
            h('span', { className: 'hc-field-label' }, '模式'),
            h('select', {
              className: 'hc-select',
              value: draft.mode,
              disabled: running || modesLoading,
              'aria-label': '第 ' + (index + 1) + ' 列模式',
              onChange: (event) => selectMode(index, event.target.value),
            },
              h('option', { value: '' }, modesLoading ? '读取中…' : '宿主默认'),
              (modes ?? []).map((mode) => h('option', {
                key: mode.id,
                value: mode.id,
                title: mode.description,
              }, mode.id + (mode.routable ? '' : ' · 不可路由'))),
            )),
          h('label', { className: 'hc-field' },
            h('span', { className: 'hc-field-label' }, '模型'),
            h('select', {
              className: 'hc-select',
              value: draft.model === null ? '' : draft.model.key,
              disabled: running || modelsLoading,
              'aria-label': '第 ' + (index + 1) + ' 列模型',
              onChange: (event) => chooseModel(index, event.target.value),
            },
              h('option', { value: '' }, modelsLoading ? '读取中…' : defaultModelLabel),
              modelOptions.map((option) => h('option', { key: option.key, value: option.key }, option.label)),
            )),
        ),
        h('div', { className: 'hc-rule' }),
        h('div', { className: 'hc-result' }, body),
      )
    }

    const alerts = []
    if (notice !== '') {
      alerts.push(h('div', { className: 'hc-alert', role: 'alert', key: 'notice' },
        h('span', { className: 'hc-alert-text' }, notice),
        h('button', { type: 'button', className: 'hc-btn hc-btn-small', onClick: () => setNotice('') }, '知道了'),
      ))
    }
    if (modesError !== null) {
      alerts.push(h('div', { className: 'hc-alert', role: 'alert', key: 'modes' },
        h('span', { className: 'hc-alert-text' }, '模式列表读取失败：' + modesError),
        h('button', { type: 'button', className: 'hc-btn hc-btn-small', onClick: () => setDataNonce((value) => value + 1) }, '重试'),
      ))
    }
    if (modelsError !== null) {
      alerts.push(h('div', { className: 'hc-alert', role: 'alert', key: 'models' },
        h('span', { className: 'hc-alert-text' }, '模型目录读取失败：' + modelsError),
        h('button', { type: 'button', className: 'hc-btn hc-btn-small', onClick: () => setDataNonce((value) => value + 1) }, '重试'),
      ))
    }

    const canRun = !running && prompt.trim() !== ''

    return h('div', { className: 'hc-root' },
      h('div', { className: 'hc-card' },
        h('header', { className: 'hc-head' },
          h('span', { className: 'hc-eyebrow' }, 'PARALLEL TRY-ON'),
          h('h1', { className: 'hc-title' }, '平行试衣间'),
          h('p', { className: 'hc-lead' }, '同一句 prompt，三套配置并排跑。每列在独立的临时会话与工作区副本里运行；回答、耗时与用量都来自宿主真实返回，没有的写「暂无」。'),
        ),
        h('section', { className: 'hc-prompt-card' },
          h('label', { className: 'hc-prompt-label', htmlFor: 'hc-prompt' }, '要试的那句话'),
          h('textarea', {
            id: 'hc-prompt',
            className: 'hc-prompt',
            rows: 3,
            value: prompt,
            placeholder: '写下一句 prompt…（Ctrl / ⌘ + Enter 开始）',
            disabled: running,
            spellCheck: false,
            onChange: (event) => setPrompt(event.target.value),
            onKeyDown: (event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault()
                if (canRun) void startRun()
              }
            },
          }),
          h('div', { className: 'hc-prompt-foot' },
            h('span', { className: 'hc-prompt-hint' }, '三列同时发出 · 每列一个临时会话 · 跑完可清理临时会话 · 关掉表面不停跑，重开还在'),
            h('div', { className: 'hc-actions' },
              !running && cols.some((col) => col.sessionId !== '')
                ? h('button', {
                    type: 'button',
                    className: 'hc-btn hc-btn-quiet',
                    onClick: () => { void cleanupSessions() },
                    title: '删除本表面创建的临时会话；若某列已被切为当前会话会列出失败原因',
                  }, '清理临时会话')
                : null,
              h('button', {
                type: 'button',
                className: 'hc-btn hc-btn-quiet',
                onClick: clearAll,
                title: '中止正在运行的列，并清空输入与结果；三列配置保留',
              }, '清空'),
              running
                ? h('button', { type: 'button', className: 'hc-btn hc-btn-danger', onClick: stopAll }, '停止')
                : h('button', {
                    type: 'button',
                    className: 'hc-btn hc-btn-primary',
                    disabled: !canRun,
                    onClick: () => { void startRun() },
                  }, hasRun ? '重跑' : '并排跑'),
            ),
          ),
        ),
        alerts.length > 0 ? h('div', { className: 'hc-alerts' }, alerts) : null,
        h('div', { className: 'hc-grid' }, COLUMN_TAGS.map((_, index) => renderColumn(index))),
        h('p', { className: 'hc-foot' },
          '耗时 = 从发出 POST /api/chat 到收到 done（或失败）的时间；用量取这一列会话的真实轮次摘要（/api/history），拿不到显示「暂无」并标出读取失败。每列在独立工作区副本里跑，不改主工作区；副本不复制 node_modules、.git、.harness、tmp 等，依赖构建类命令可能跑不了。'),
      ),
    )
  }

  return { render: { compare: () => h(CompareView) } }
}
