import type {
  ActivityEvent,
  Approval,
  AskQuestion,
  ChatItem,
  DiffLine,
  FileChange,
  Notification,
  Plan,
  Session,
  Source,
  ToolKind,
  ToolRun,
  Toast,
} from '../types'
import { uid } from './format'

export interface SimPort {
  getSession(sessionId: string): Session | undefined
  appendItem(sessionId: string, item: ChatItem): string
  updateItem(sessionId: string, itemId: string, updater: (item: ChatItem) => ChatItem): void
  patchSession(sessionId: string, patch: Partial<Session>): void
  setPlan(sessionId: string, plan: Plan): void
  addChange(sessionId: string, change: FileChange): void
  addActivity(sessionId: string, event: ActivityEvent): void
  updateActivity(sessionId: string, eventId: string, patch: Partial<ActivityEvent>): void
  pushNotification(notification: Omit<Notification, 'id' | 'ts' | 'read'>): void
  toast(text: string, tone?: Toast['tone']): void
  finishRun(sessionId: string): void
  isCancelled(sessionId: string): boolean
}

type Scenario = 'feature' | 'fix' | 'research' | 'summary' | 'structure' | 'ui'

const modelLabels: Record<string, string> = {
  'deepseek-v4.1-flash': 'DeepSeek V4.1 Flash',
  'deepseek-v4.1-pro': 'DeepSeek V4.1 Pro',
  'gpt-5.2-codex': 'GPT-5.2 Codex',
  'claude-sonnet-4.6': 'Claude Sonnet 4.6',
  'qwen3.5-32b': 'Qwen 3.5 32B',
}

const modelLabel = (id: string) => modelLabels[id] ?? id

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

class DemoCancelled extends Error {}

function pickScenario(prompt: string): Scenario {
  if (/修复|修一下|修掉|修好|bug|失败|重连|报错|崩溃|异常|出错|不工作|error/i.test(prompt)) return 'fix'
  if (/项目(的)?结构|目录结构|前端入口|入口文件|从哪(里|儿)开始|怎么启动|如何运行|架构|project structure|codebase/i.test(prompt)) return 'structure'
  if (/移动端|响应式|窄屏|适配|断点|布局|界面|UI|样式/i.test(prompt)) return 'ui'
  if (/调研|研究|搜索资料|参考资料|research|对比|帮我查/i.test(prompt)) return 'research'
  if (/总结|摘要|日报|汇总|summary/i.test(prompt)) return 'summary'
  return 'feature'
}

function featureSteps(prompt: string): string[] {
  if (/文件|排序|空状态|面板/i.test(prompt)) {
    return [
      '读取文件面板与相关组件',
      '实现按修改时间排序的开关',
      '去掉重复的空状态文案',
      '运行类型检查与测试',
      '汇总变更与风险',
    ]
  }
  if (/快捷键|键盘|keyboard/i.test(prompt)) {
    return [
      '读取快捷键监听与设置页',
      '补齐平台键位说明',
      '处理快捷键冲突',
      '验证键盘路径',
      '汇总变更与风险',
    ]
  }
  if (/导出|CSV|csv/i.test(prompt)) {
    return [
      '定位导出入口与筛选行',
      '调整导出按钮布局',
      '补齐空状态与提示',
      '验证下载与筛选',
      '汇总变更与风险',
    ]
  }
  if (/终端|清屏|terminal|clear/i.test(prompt)) {
    return [
      '检查终端头部与焦点',
      '加入清屏入口',
      '补充键盘说明',
      '验证输入与滚动',
      '汇总变更与风险',
    ]
  }
  return [
    '读取项目规则与相关组件',
    '实现输入框与运行状态',
    '更新会话流卡片',
    '运行类型检查与测试',
    '汇总变更与风险',
  ]
}

function chunksOf(text: string): string[] {
  const parts = text.match(/[\s\S]{1,4}/g) ?? []
  return parts
}

function makeDiff(file: string): DiffLine[] {
  return [
    { type: 'hunk', text: '@@ -41,12 +41,30 @@ export function Composer() {' },
    { type: 'ctx', text: '  return (' },
    { type: 'ctx', text: '    <div className="composer">' },
    { type: 'add', text: '      <ContextChips items={mentions} />' },
    { type: 'add', text: '      <textarea' },
    { type: 'add', text: '        value={draft}' },
    { type: 'add', text: '        onChange={(event) => setDraft(event.target.value)}' },
    { type: 'add', text: '        onKeyDown={submitOnEnter}' },
    { type: 'add', text: '        placeholder="给 Harness 下达任务…"' },
    { type: 'add', text: '      />' },
    { type: 'ctx', text: '      <div className="composer-bar">' },
    { type: 'del', text: '        <span className="hint">Enter 发送</span>' },
    { type: 'add', text: '        <PlanToggle checked={planMode} />' },
    { type: 'add', text: '        <ModelPicker value={model} />' },
    { type: 'add', text: '        <EffortPicker value={effort} />' },
    { type: 'add', text: '        <PermissionChip value={permission} />' },
    { type: 'add', text: '        <RunButton status={status} onClick={submit} />' },
    { type: 'ctx', text: '      </div>' },
    { type: 'ctx', text: '    </div>' },
    { type: 'meta', text: `${file} · +24 −9` },
  ]
}

function sourceList(): Source[] {
  return [
    { title: 'Introducing Codex', url: 'https://openai.com/index/introducing-codex/', domain: 'openai.com' },
    { title: 'Claude Code overview', url: 'https://docs.anthropic.com/en/docs/claude-code/overview', domain: 'anthropic.com' },
    { title: 'OpenCode — AI coding agent', url: 'https://github.com/sst/opencode', domain: 'github.com' },
    { title: 'OpenHands: Open Platform for AI Software Developers', url: 'https://github.com/All-Hands-AI/OpenHands', domain: 'github.com' },
    { title: 'Designing agent interfaces', url: 'https://www.nngroup.com/articles/agentic-ai/', domain: 'nngroup.com' },
  ]
}

function stabilizeStreamingMarkdown(text: string) {
  const marks = [...text.matchAll(/\*\*/g)]
  if (marks.length % 2 === 1) {
    const last = marks[marks.length - 1]
    return text.slice(0, last.index) + text.slice((last.index ?? 0) + 2)
  }
  return text
}

async function streamAssistant(port: SimPort, sessionId: string, text: string, model?: string, citations?: Source[]) {
  if (port.isCancelled(sessionId)) throw new DemoCancelled()
  const id = uid('msg')
  port.appendItem(sessionId, {
    kind: 'assistant',
    id,
    ts: Date.now(),
    text: '',
    streaming: true,
    model,
    citations,
  })
  let buffer = ''
  for (const chunk of chunksOf(text)) {
    if (port.isCancelled(sessionId)) throw new DemoCancelled()
    buffer += chunk
    const snapshot = stabilizeStreamingMarkdown(buffer)
    port.updateItem(sessionId, id, (item) =>
      item.kind === 'assistant' ? { ...item, text: snapshot } : item,
    )
    await wait(/[。！？\n]/.test(chunk) ? 46 : 18)
  }
  port.updateItem(sessionId, id, (item) =>
    item.kind === 'assistant' ? { ...item, text, streaming: false } : item,
  )
  return id
}

async function runTool(
  port: SimPort,
  sessionId: string,
  options: {
    kind: ToolKind
    label: string
    target?: string
    duration?: number
    input?: string
    output?: string
    diff?: DiffLine[]
    sources?: Source[]
    meta?: string
    detail?: string
    agentName?: string
    progress?: number
  },
) {
  if (port.isCancelled(sessionId)) throw new DemoCancelled()
  const id = uid('tool')
  const itemId = uid('msg')
  const activityId = uid('ev')
  const startedAt = Date.now()
  const tool: ToolRun = {
    id,
    kind: options.kind,
    label: options.label,
    target: options.target,
    status: 'running',
    startedAt,
    input: options.input,
    meta: options.meta,
    detail: options.detail,
    agentName: options.agentName,
    progress: options.progress ?? 12,
    diff: options.diff,
    sources: options.sources,
  }
  port.appendItem(sessionId, { kind: 'tool', id: itemId, ts: startedAt, tool })
  port.addActivity(sessionId, {
    id: activityId,
    ts: startedAt,
    kind: options.kind === 'subagent' ? 'subagent' : 'tool',
    label: `${options.label}${options.target ? ` · ${options.target}` : ''}`,
    status: 'running',
  })

  const duration = options.duration ?? 700
  const slices = 6
  for (let index = 1; index <= slices; index += 1) {
    await wait(duration / slices)
    if (port.isCancelled(sessionId)) throw new DemoCancelled()
    if (options.kind === 'subagent') {
      port.updateItem(sessionId, itemId, (item) =>
        item.kind === 'tool' && item.tool.id === tool.id
          ? { ...item, tool: { ...item.tool, progress: Math.min(96, Math.round((index / slices) * 100)) } }
          : item,
      )
    }
  }

  const finished: ToolRun = {
    ...tool,
    status: 'done',
    endedAt: startedAt + duration,
    output: options.output,
    sources: options.sources,
    progress: 100,
    meta: options.meta,
  }
  port.updateItem(sessionId, itemId, (item) =>
    item.kind === 'tool' && item.tool.id === tool.id ? { ...item, tool: finished } : item,
  )
  port.updateActivity(sessionId, activityId, {
    status: 'done',
    durationMs: duration,
  })
  const current = port.getSession(sessionId)
  if (current) {
    port.patchSession(sessionId, {
      tokens: {
        input: current.tokens.input + (options.kind === 'web' ? 420 : 160),
        output: current.tokens.output + (options.kind === 'subagent' ? 260 : 70),
      },
      contextUsed: Math.min(current.contextWindow - 1200, current.contextUsed + 260),
    })
  }
  return finished
}

function planTemplate(scenario: Scenario, prompt = ''): Plan {
  if (scenario === 'fix') {
    return {
      id: uid('plan'),
      title: '定位并修复回归',
      steps: [
        { id: 'f1', text: '确认失败路径与重放游标', status: 'active' },
        { id: 'f2', text: '修正事件序号并保留兼容读取', status: 'pending' },
        { id: 'f3', text: '补齐回归测试', status: 'pending' },
        { id: 'f4', text: '运行测试套件', status: 'pending' },
      ],
    }
  }
  if (scenario === 'research') {
    return {
      id: uid('plan'),
      title: '调研同类工作台',
      steps: [
        { id: 'r1', text: '拆解要回答的问题', status: 'active' },
        { id: 'r2', text: '检索并读取来源', status: 'pending' },
        { id: 'r3', text: '交叉验证结论', status: 'pending' },
        { id: 'r4', text: '输出可落地的建议', status: 'pending' },
      ],
    }
  }
  if (scenario === 'structure') {
    return {
      id: uid('plan'),
      title: '梳理项目结构与入口',
      steps: [
        { id: 'p1', text: '读取项目规则与目录', status: 'active' },
        { id: 'p2', text: '定位前端入口与壳层', status: 'pending' },
        { id: 'p3', text: '说明视图与状态边界', status: 'pending' },
        { id: 'p4', text: '汇总启动路径', status: 'pending' },
      ],
    }
  }
  if (scenario === 'ui') {
    return {
      id: uid('plan'),
      title: '检查界面与窄屏适配',
      steps: [
        { id: 'p1', text: '读取壳层与断点规则', status: 'active' },
        { id: 'p2', text: '核对顶栏、抽屉与设置', status: 'pending' },
        { id: 'p3', text: '核对文件与输入区窄屏布局', status: 'pending' },
        { id: 'p4', text: '汇总可改进项', status: 'pending' },
      ],
    }
  }
  if (scenario === 'summary') {
    return {
      id: uid('plan'),
      title: '整理本轮变更',
      steps: [
        { id: 's1', text: '读取工作树与 diff', status: 'active' },
        { id: 's2', text: '按文件与风险分组', status: 'pending' },
        { id: 's3', text: '生成摘要并写入日报', status: 'pending' },
      ],
    }
  }
  return {
    id: uid('plan'),
    title: '实现这次改动',
    steps: featureSteps(prompt).map((text, index) => ({
      id: `p${index + 1}`,
      text,
      status: index === 0 ? ('active' as const) : ('pending' as const),
    })),
  }
}

function setStep(port: SimPort, sessionId: string, index: number, status: 'active' | 'done') {
  const plan = port.getSession(sessionId)?.plan
  if (!plan) return
  const steps = plan.steps.map((step, stepIndex) => {
    if (stepIndex === index) return { ...step, status }
    if (status === 'done' && stepIndex === index + 1 && step.status === 'pending') return { ...step, status: 'active' as const }
    return step
  })
  port.setPlan(sessionId, { ...plan, steps })
}

async function requireApproval(
  port: SimPort,
  sessionId: string,
  input: { title: string; command: string; reason: string; risk: Approval['risk']; detail?: string },
) {
  const session = port.getSession(sessionId)
  if (!session) return false
  if (session.autoApproved?.includes(input.command)) {
    port.addActivity(sessionId, {
      id: uid('ev'),
      ts: Date.now(),
      kind: 'approval',
      label: `自动允许 · ${input.command}`,
      detail: '已记住允许',
      status: 'done',
    })
    return true
  }
  if (session.permission === 'full') {
    port.toast('完全访问模式：命令已自动执行', 'info')
    port.addActivity(sessionId, {
      id: uid('ev'),
      ts: Date.now(),
      kind: 'approval',
      label: `自动允许 · ${input.command}`,
      detail: '完全访问模式',
      status: 'done',
    })
    return true
  }

  const approval: Approval = {
    id: uid('ap'),
    title: input.title,
    toolKind: 'bash',
    reason: input.reason,
    detail: input.detail ?? '工作目录 G:\\work\\harness',
    command: input.command,
    risk: input.risk,
    status: 'pending',
  }
  port.appendItem(sessionId, { kind: 'approval', id: uid('msg'), ts: Date.now(), approval })
  port.patchSession(sessionId, { status: 'waiting', lastEvent: `等待批准 · ${input.command}` })
  port.pushNotification({
    title: '等待批准',
    detail: input.command,
    tone: 'warning',
    sessionId,
  })
  const activityId = uid('ev')
  port.addActivity(sessionId, {
    id: activityId,
    ts: Date.now(),
    kind: 'approval',
    label: `请求批准 · ${input.command}`,
    status: 'waiting',
  })

  const decision = await new Promise<Approval['status']>((resolve) => {
    const check = () => {
      if (port.isCancelled(sessionId)) {
        resolve('denied')
        return
      }
      const current = port.getSession(sessionId)
      const item = current?.messages.find(
        (entry): entry is Extract<ChatItem, { kind: 'approval' }> =>
          entry.kind === 'approval' && entry.approval.id === approval.id,
      )
      if (item && item.approval.status !== 'pending') {
        resolve(item.approval.status)
        return
      }
      setTimeout(check, 180)
    }
    check()
  })

  if (decision === 'denied') {
    port.updateActivity(sessionId, activityId, {
      label: `拒绝 · ${input.command}`,
      status: 'error',
    })
    port.patchSession(sessionId, { status: 'running', lastEvent: '已拒绝命令，继续运行' })
    return false
  }

  port.updateActivity(sessionId, activityId, {
    label: `批准 · ${input.command}`,
    detail: decision === 'always' ? '始终允许' : '允许一次',
    status: 'done',
  })
  port.patchSession(sessionId, {
    status: 'running',
    lastEvent: '命令已批准，继续运行',
    permission: decision === 'always' ? 'auto' : session.permission,
  })
  return true
}

async function askQuestion(port: SimPort, sessionId: string, question: Omit<AskQuestion, 'id' | 'status'>) {
  const payload: AskQuestion = { ...question, id: uid('q'), status: 'pending' }
  port.appendItem(sessionId, { kind: 'question', id: uid('msg'), ts: Date.now(), question: payload })
  port.patchSession(sessionId, { status: 'waiting', lastEvent: '等待你的选择' })
  port.pushNotification({ title: 'Harness 在等你', detail: question.question, tone: 'info', sessionId })
  const activityId = uid('ev')
  port.addActivity(sessionId, {
    id: activityId,
    ts: Date.now(),
    kind: 'approval',
    label: `等待选择 · ${question.question}`,
    status: 'waiting',
  })
  const answer = await new Promise<string[]>((resolve) => {
    const check = () => {
      if (port.isCancelled(sessionId)) {
        resolve([])
        return
      }
      const current = port.getSession(sessionId)
      const item = current?.messages.find(
        (entry): entry is Extract<ChatItem, { kind: 'question' }> =>
          entry.kind === 'question' && entry.question.id === payload.id,
      )
      if (item && item.question.status === 'answered') {
        resolve(item.question.answer ?? [])
        return
      }
      setTimeout(check, 220)
    }
    check()
  })
  port.updateActivity(sessionId, activityId, {
    label: answer.length > 0 ? `已选择 · ${answer.join(' / ')}` : '已跳过选择',
    status: answer.length > 0 ? 'done' : 'error',
  })
  port.patchSession(sessionId, { status: 'running', lastEvent: '继续运行' })
  return answer
}

function finish(
  port: SimPort,
  sessionId: string,
  session: Session,
  extras: { outputTokens?: number; inputTokens?: number; contextDelta?: number; lastEvent?: string },
) {
  port.patchSession(sessionId, {
    tokens: {
      input: session.tokens.input + (extras.inputTokens ?? 2860),
      output: session.tokens.output + (extras.outputTokens ?? 1240),
    },
    contextUsed: Math.min(
      session.contextWindow - 1600,
      session.contextUsed + (extras.contextDelta ?? 5400),
    ),
    lastEvent: extras.lastEvent ?? '本轮完成',
  })
  port.finishRun(sessionId)
}

async function reviewPlan(port: SimPort, sessionId: string, plan: Plan) {
  const approval: Approval = {
    id: uid('ap'),
    title: '执行计划',
    toolKind: 'todo',
    reason: '计划模式已开启。批准后才会开始读取、修改文件或运行命令。',
    detail: plan.steps.map((step, index) => `${index + 1}. ${step.text}`).join('\n'),
    risk: 'low',
    status: 'pending',
  }
  port.appendItem(sessionId, { kind: 'approval', id: uid('msg'), ts: Date.now(), approval })
  port.patchSession(sessionId, { status: 'waiting', lastEvent: '等待批准 · 执行计划' })
  port.pushNotification({
    title: '计划等待批准',
    detail: `${plan.title} · ${plan.steps.length} 个步骤`,
    tone: 'warning',
    sessionId,
  })
  const activityId = uid('ev')
  port.addActivity(sessionId, {
    id: activityId,
    ts: Date.now(),
    kind: 'approval',
    label: '等待批准 · 执行计划',
    status: 'waiting',
  })
  const decision = await new Promise<Approval['status']>((resolve) => {
    const check = () => {
      if (port.isCancelled(sessionId)) {
        resolve('denied')
        return
      }
      const current = port.getSession(sessionId)
      const item = current?.messages.find(
        (entry): entry is Extract<ChatItem, { kind: 'approval' }> =>
          entry.kind === 'approval' && entry.approval.id === approval.id,
      )
      if (item && item.approval.status !== 'pending') {
        resolve(item.approval.status)
        return
      }
      setTimeout(check, 180)
    }
    check()
  })
  if (decision === 'denied') {
    port.updateActivity(sessionId, activityId, { label: '计划未执行', status: 'error' })
    return false
  }
  port.updateActivity(sessionId, activityId, { label: '批准执行计划', status: 'done' })
  port.patchSession(sessionId, { status: 'running', lastEvent: '计划已批准，开始执行' })
  return true
}

export function startDemoRun(port: SimPort, sessionId: string, prompt: string, planMode = false) {
  const scenario = pickScenario(prompt)
  void (async () => {
    const session = port.getSession(sessionId)
    if (!session) return
    const startedAt = Date.now()
    port.patchSession(sessionId, {
      status: 'running',
      runStartedAt: startedAt,
      lastEvent: '正在分析请求',
    })
    port.addActivity(sessionId, {
      id: uid('ev'),
      ts: startedAt,
      kind: 'run',
      label: '开始运行',
      detail: `${modelLabel(session.model)} · ${session.effort} 推理`,
      status: 'running',
    })

    await wait(520)
    if (port.isCancelled(sessionId)) return

    const reasoning = {
      feature: '先确认规则与现有组件，再把改动收敛到输入框和运行卡片。不先动数据层，避免一次改太多。',
      fix: '先找游标写错的位置，再补一条能复现重连的测试。修完要跑完整测试，而不是只跑新增用例。',
      research: '把问题拆成「信息架构」「运行可见性」「审批位置」三块，分别找可验证的实现，再判断哪些适合我们。',
      summary: '先读工作树与 diff，再按文件和风险分组。摘要要能回答「改了什么、为什么、还剩什么」。',
      structure: '先找入口和目录边界，再看壳层如何挂载视图。这次只读，不改任何文件。',
      ui: '先看断点和壳层，再逐项核对抽屉、设置、文件与输入区；演示运行时只做只读说明。',
    }[scenario]
    const reasoningId = uid('msg')
    const reasoningStarted = Date.now()
    port.appendItem(sessionId, {
      kind: 'reasoning',
      id: reasoningId,
      ts: reasoningStarted,
      text: reasoning,
      durationSec: undefined,
    })

    await wait(780)
    if (port.isCancelled(sessionId)) return
    port.updateItem(sessionId, reasoningId, (item) =>
      item.kind === 'reasoning'
        ? { ...item, durationSec: Math.max(1, Math.round((Date.now() - reasoningStarted) / 1000)) }
        : item,
    )

    const plan = planTemplate(scenario, prompt)
    port.setPlan(sessionId, plan)
    port.appendItem(sessionId, { kind: 'plan', id: uid('msg'), ts: Date.now(), plan })
    port.patchSession(sessionId, { lastEvent: '已生成执行计划' })

    if (planMode) {
      const pendingPlan = {
        ...plan,
        steps: plan.steps.map((step) => ({ ...step, status: 'pending' as const })),
      }
      port.setPlan(sessionId, pendingPlan)
      const approved = await reviewPlan(port, sessionId, pendingPlan)
      if (port.isCancelled(sessionId)) return
      if (!approved) {
        await streamAssistant(
          port,
          sessionId,
          '计划没有执行。你可以调整目标、补充约束，或关闭计划模式后直接让我开始。工作区没有发生任何改动。',
          session.model,
        )
        port.appendItem(sessionId, {
          kind: 'notice',
          id: uid('msg'),
          ts: Date.now(),
          text: '计划未执行 · 工作区未修改',
          tone: 'warning',
        })
        finish(port, sessionId, session, { lastEvent: '计划未执行', contextDelta: 800 })
        return
      }
      setStep(port, sessionId, 0, 'active')
    }

    try {
      if (scenario === 'feature') {
        await runFeature(port, sessionId, prompt, session, startedAt)
      } else if (scenario === 'fix') {
        await runFix(port, sessionId, prompt, session, startedAt)
      } else if (scenario === 'research') {
        await runResearch(port, sessionId, prompt, session, startedAt)
      } else if (scenario === 'structure') {
        await runStructure(port, sessionId, prompt, session, startedAt)
      } else if (scenario === 'ui') {
        await runUi(port, sessionId, prompt, session, startedAt)
      } else {
        await runSummary(port, sessionId, prompt, session, startedAt)
      }
    } catch (error) {
      if (!(error instanceof DemoCancelled)) throw error
    }
  })()
}

async function runStructure(port: SimPort, sessionId: string, prompt: string, session: Session, startedAt: number) {
  const compact = prompt.replace(/\s+/g, ' ').slice(0, 34)
  await runTool(port, sessionId, {
    kind: 'read',
    label: '读取项目规则',
    target: 'AGENTS.md',
    duration: 380,
    output: '## Harness 开发边界\n\n前端在 clients/web；内核、模型适配与运行协议在仓库其他位置。Web 只消费运行事件，不维护第二份运行事实。',
  })
  setStep(port, sessionId, 0, 'done')
  setStep(port, sessionId, 1, 'active')

  await runTool(port, sessionId, {
    kind: 'glob',
    label: '扫描前端目录',
    target: 'clients/web/src/**/*.{ts,tsx,css}',
    duration: 240,
    output: 'App.tsx\nmain.tsx\ncomponents/shell/*\ncomponents/chat/*\ncomponents/views/*\ncomponents/inspector/*\nlib/store.ts\nlib/simulator.ts\nstyles/*.css',
  })
  await runTool(port, sessionId, {
    kind: 'read',
    label: '读取前端入口',
    target: 'clients/web/src/App.tsx',
    duration: 460,
    output: 'App 负责壳层：Rail + Sidebar + TopBar + Stage + StatusBar；二级视图按 view 懒加载；设置、命令面板和通知是全局浮层。',
  })
  setStep(port, sessionId, 1, 'done')
  setStep(port, sessionId, 2, 'active')

  await streamAssistant(
    port,
    sessionId,
    `针对「${compact}」，这是演示工作区的结构。**只读说明，没有修改文件。**

- 入口：\`clients/web/src/main.tsx\` 挂载 \`App\`；\`App.tsx\` 负责壳层与视图切换。
- 壳层：\`components/shell\` 放 Rail、Sidebar、TopBar、StatusBar；\`components/chat\` 放会话流、输入框、审批卡和计划卡。
- 视图：\`components/views\` 是任务、用量、扩展、文件等二级页；\`components/inspector\` 是右侧轨迹、文件、变更与上下文。
- 状态与运行：\`lib/store.ts\` 管会话与 UI 状态，\`lib/simulator.ts\` 提供演示运行；真实内核接入后替换这一层。
- 样式：\`styles/tokens.css\` 定义主题与密度，其余样式按壳层、会话、视图拆分。
- 启动：在 \`clients/web\` 运行 \`npm run dev\`；构建用 \`npm run build\`。

需要的话，我可以继续展开某个目录，或按一条请求路径从入口讲到工具调用。`,
    session.model,
  )
  setStep(port, sessionId, 2, 'done')
  setStep(port, sessionId, 3, 'active')
  setStep(port, sessionId, 3, 'done')

  port.appendItem(sessionId, {
    kind: 'notice',
    id: uid('msg'),
    ts: Date.now(),
    text: '结构说明完成 · 未修改文件',
    tone: 'info',
  })
  finish(port, sessionId, session, {
    lastEvent: '结构说明完成 · 只读',
    contextDelta: 1400,
    inputTokens: 1800,
    outputTokens: 980,
  })
}

async function runUi(port: SimPort, sessionId: string, prompt: string, session: Session, startedAt: number) {
  const compact = prompt.replace(/\s+/g, ' ').slice(0, 34)
  await runTool(port, sessionId, {
    kind: 'read',
    label: '读取断点与壳层规则',
    target: 'src/styles/app.css',
    duration: 360,
    output: '断点：960 抽屉与侧栏、720 顶栏与状态栏精简、640 输入区触控与提示。',
  })
  setStep(port, sessionId, 0, 'done')
  setStep(port, sessionId, 1, 'active')
  await runTool(port, sessionId, {
    kind: 'glob',
    label: '扫描界面样式',
    target: 'src/styles/*.css',
    duration: 240,
    output: 'app.css\nchat.css\noverlays.css\nviews.css\ninspector.css\ntokens.css',
  })
  setStep(port, sessionId, 1, 'done')
  setStep(port, sessionId, 2, 'active')
  await streamAssistant(
    port,
    sessionId,
    `针对「${compact}」，演示运行时不能真的打开 390 视口逐像素检查，但按当前实现可以先给你一份只读核对：

- 壳层：960 以下切抽屉，设置改成整页 + 分组下拉；文件页在 390 使用资源管理器/编辑器单栏切换。
- 对话：顶栏、左栏和输入区已放大触控目标；状态栏在窄屏隐藏版本/沙箱段，只保留任务、ctx 与 LOCAL。
- 仍需注意：顶栏图标还没有到 44px；输入区占高、代码视图与终端的窄屏滚动方式仍值得再验。
- 这份结论来自预置演示，不是真实浏览器扫描；真实适配问题仍应以 1600/390 截图为准。`,
    session.model,
  )
  setStep(port, sessionId, 2, 'done')
  setStep(port, sessionId, 3, 'active')
  setStep(port, sessionId, 3, 'done')
  port.appendItem(sessionId, {
    kind: 'notice',
    id: uid('msg'),
    ts: Date.now(),
    text: '窄屏核对完成 · 未修改文件',
    tone: 'info',
  })
  finish(port, sessionId, session, {
    lastEvent: '窄屏核对完成 · 只读',
    contextDelta: 1200,
    inputTokens: 1600,
    outputTokens: 860,
  })
}

async function runFeature(port: SimPort, sessionId: string, prompt: string, session: Session, startedAt: number) {
  const compact = prompt.replace(/\s+/g, ' ').slice(0, 34)
  await runTool(port, sessionId, {
    kind: 'read',
    label: '读取项目规则',
    target: 'AGENTS.md',
    duration: 420,
    output: '## Harness 开发边界\n\n这是独立 Agent Harness。CLI 与 TUI 接运行协议；它们不实现核心调度。\n\n- 子代理负责实现，主代理负责定任务和验收。\n- 每个能跑的状态提交一次。',
  })
  await runTool(port, sessionId, {
    kind: 'read',
    label: '读取',
    target: 'src/components/Composer.tsx',
    duration: 560,
    output: '输入框目前只有一个 textarea 与发送按钮。模型、权限和计划模式散落在设置页里，需要收回到底栏。',
  })
  setStep(port, sessionId, 0, 'done')
  setStep(port, sessionId, 1, 'active')

  await streamAssistant(
    port,
    sessionId,
    `针对「${compact}」，我先把输入框改成运行控制台：模型、推理强度、权限模式和计划模式都压在底栏，输入区只负责内容。\n\n这样发出请求之前，你能在同一处看清这次运行会用哪个模型、要不要审批、是不是只出计划。`,
    session.model,
  )

  if (/先|方案|选择/.test(prompt)) {
    const answer = await askQuestion(port, sessionId, {
      question: '先落地哪一层？',
      hint: '这会决定我先展开哪一组组件，其他部分随后补齐。',
      options: [
        { label: '运行卡片', description: '工具、审批、子代理统一成流内卡片' },
        { label: '文件与 diff', description: '右侧面板先接文件树与变更' },
        { label: '任务视图', description: '先把后台任务与自动化做完整' },
      ],
    })
    if (port.isCancelled(sessionId)) return
    if (answer.length > 0) {
      await streamAssistant(port, sessionId, `好，先做「${answer[0]}」。其余两处保留入口，不半途铺开。`, session.model)
    }
  }

  const changeA: FileChange = {
    path: 'src/components/Composer.tsx',
    status: 'M',
    additions: 24,
    deletions: 9,
    diff: makeDiff('Composer.tsx'),
  }
  port.addChange(sessionId, changeA)
  await runTool(port, sessionId, {
    kind: 'edit',
    label: '编辑',
    target: 'src/components/Composer.tsx',
    duration: 1240,
    meta: '+24 −9',
    diff: changeA.diff,
  })
  setStep(port, sessionId, 1, 'done')
  setStep(port, sessionId, 2, 'active')

  const changeB: FileChange = {
    path: 'src/components/RunInspector.tsx',
    status: 'A',
    additions: 38,
    deletions: 0,
    diff: [
      { type: 'hunk', text: '@@ -0,0 +1,16 @@' },
      { type: 'add', text: 'export function RunInspector() {' },
      { type: 'add', text: '  const session = useActiveSession()' },
      { type: 'add', text: '  return (' },
      { type: 'add', text: '    <aside className="inspector">' },
      { type: 'add', text: '      <InspectorTabs />' },
      { type: 'add', text: '      <ActivityFeed items={session.activity} />' },
      { type: 'add', text: '    </aside>' },
      { type: 'add', text: '  )' },
      { type: 'add', text: '}' },
    ],
  }
  port.addChange(sessionId, changeB)
  await runTool(port, sessionId, {
    kind: 'write',
    label: '新建',
    target: 'src/components/RunInspector.tsx',
    duration: 980,
    meta: '+38',
    diff: changeB.diff,
  })
  await streamAssistant(
    port,
    sessionId,
    '运行卡片已经统一：工具、审批、子代理共用一套头部——图标、动作、目标、耗时、状态。展开才显示输入与输出，收起时只占一行。右侧轨道按「轨迹 / 文件 / 变更 / 上下文」拆开，避免一个面板塞四种信息。',
    session.model,
  )
  setStep(port, sessionId, 2, 'done')
  setStep(port, sessionId, 3, 'active')

  const allowed = await requireApproval(port, sessionId, {
    title: '运行类型检查',
    command: 'npm run check',
    reason: '命令会执行项目脚本并写入 TypeScript 缓存，需要你的批准。',
    risk: 'low',
  })
  if (port.isCancelled(sessionId)) return

  if (allowed) {
    await runTool(port, sessionId, {
      kind: 'bash',
      label: '运行类型检查',
      target: 'npm run check',
      duration: 1680,
      input: '$ npm run check',
      output: '> tsc --noEmit\n\n✓ 0 errors · 1.31s',
      meta: '已批准',
    })
  } else {
    await streamAssistant(
      port,
      sessionId,
      '类型检查被拒绝，我没有继续执行命令。改动仍在工作区里，你可以自己运行 `npm run check`，或者允许我重试。',
      session.model,
    )
    port.appendItem(sessionId, {
      kind: 'notice',
      id: uid('msg'),
      ts: Date.now(),
      text: '类型检查未运行 · 变更尚未验证',
      tone: 'warning',
    })
    finish(port, sessionId, session, { lastEvent: '已停止 · 等待验证', contextDelta: 3600 })
    return
  }
  setStep(port, sessionId, 3, 'done')
  setStep(port, sessionId, 4, 'active')

  await runTool(port, sessionId, {
    kind: 'subagent',
    label: '子智能体',
    target: 'layout-auditor',
    agentName: 'layout-auditor',
    duration: 2400,
    progress: 100,
    meta: '3 档视口',
    detail: '逐档检查 1440 / 1024 / 768：侧栏在 1024 以下折叠，右面板改为抽屉，消息列保持 820px。',
  })

  await streamAssistant(
    port,
    sessionId,
    '这一轮完成了三件事：输入框收拢运行参数、运行卡片统一状态语言、右面板拆成四个可验证的视图。\n\n- `Composer.tsx`：底栏加入计划与权限控制\n- `RunInspector.tsx`：轨迹与上下文面板\n- 类型检查通过；窄屏审查没有发现溢出\n\n下一轮建议接真实事件流，再补键盘导航。',
    session.model,
  )
  port.appendItem(sessionId, {
    kind: 'notice',
    id: uid('msg'),
    ts: Date.now(),
    text: '已修改 2 个文件 · 类型检查通过 · 创建检查点 checkpoint-auto',
    tone: 'success',
  })
  setStep(port, sessionId, 4, 'done')
  finish(port, sessionId, session, {
    lastEvent: '本轮完成 · 2 个文件',
    inputTokens: 3180,
    outputTokens: 1460,
    contextDelta: 6100,
  })
  port.addActivity(sessionId, {
    id: uid('ev'),
    ts: Date.now(),
    kind: 'run',
    label: '本轮完成',
    detail: `${Math.round((Date.now() - startedAt) / 1000)}s · 2 个文件变更`,
    status: 'done',
  })
}

async function runFix(port: SimPort, sessionId: string, prompt: string, session: Session, startedAt: number) {
  await runTool(port, sessionId, {
    kind: 'grep',
    label: '搜索重放逻辑',
    target: 'cursor|replay|lastEvent',
    duration: 620,
    output: 'src/lib/events.ts:88  const cursor = messages.length\nsrc/lib/events.ts:142 replaySince(cursor)\ntests/stream.test.ts:31  expect(items).toHaveLength(3)',
  })
  await runTool(port, sessionId, {
    kind: 'read',
    label: '读取',
    target: 'src/lib/events.ts',
    duration: 460,
    output: 'export function cursorFor(session: Session) {\n  return session.messages.length\n}\n\nexport function replaySince(cursor: number) {\n  return events.filter((event) => event.seq > cursor)\n}',
  })
  setStep(port, sessionId, 0, 'done')
  setStep(port, sessionId, 1, 'active')

  await streamAssistant(
    port,
    sessionId,
    '问题确认了：`cursorFor` 返回消息条数，但 `replaySince` 按事件序号过滤。重连时两者不在同一坐标系，最后一个事件会被补发两次。改成事件序号，并保留旧字段的读取路径。',
    session.model,
  )

  const change: FileChange = {
    path: 'src/lib/events.ts',
    status: 'M',
    additions: 11,
    deletions: 4,
    diff: [
      { type: 'hunk', text: '@@ -84,10 +84,17 @@ export function cursorFor(session: Session) {' },
      { type: 'del', text: '  return session.messages.length' },
      { type: 'add', text: '  return session.events.at(-1)?.seq ?? 0' },
      { type: 'ctx', text: '}' },
      { type: 'add', text: '' },
      { type: 'add', text: 'export function replaySince(seq: number) {' },
      { type: 'add', text: '  return events.filter((event) => event.seq > seq)' },
      { type: 'add', text: '}' },
    ],
  }
  port.addChange(sessionId, change)
  await runTool(port, sessionId, {
    kind: 'edit',
    label: '编辑',
    target: 'src/lib/events.ts',
    duration: 980,
    meta: '+11 −4',
    diff: change.diff,
  })
  setStep(port, sessionId, 1, 'done')
  setStep(port, sessionId, 2, 'active')

  await runTool(port, sessionId, {
    kind: 'edit',
    label: '补回归测试',
    target: 'tests/stream.test.ts',
    duration: 760,
    meta: '+24 −1',
    diff: [
      { type: 'hunk', text: '@@ -28,6 +28,29 @@ describe("stream replay", () => {' },
      { type: 'ctx', text: '  it("reconnects once", () => {' },
      { type: 'add', text: '    const first = replaySince(0)' },
      { type: 'add', text: '    const second = replaySince(first.at(-1)!.seq)' },
      { type: 'add', text: '    expect(second).toHaveLength(0)' },
      { type: 'ctx', text: '  })' },
    ],
  })
  setStep(port, sessionId, 2, 'done')
  setStep(port, sessionId, 3, 'active')

  const allowed = await requireApproval(port, sessionId, {
    title: '运行测试套件',
    command: 'npm test -- tests/stream.test.ts',
    reason: '命令会执行项目脚本并写入测试缓存，需要你的批准。',
    risk: 'low',
  })
  if (port.isCancelled(sessionId)) return

  if (!allowed) {
    await streamAssistant(port, sessionId, '测试被拒绝。修复已写入，但没有运行验证。这条变更我会标成「未验证」，等你决定何时运行。', session.model)
    port.appendItem(sessionId, {
      kind: 'notice',
      id: uid('msg'),
      ts: Date.now(),
      text: '变更未验证 · 测试命令被拒绝',
      tone: 'warning',
    })
    finish(port, sessionId, session, { lastEvent: '已停止 · 未验证', contextDelta: 2800 })
    return
  }

  await runTool(port, sessionId, {
    kind: 'bash',
    label: '运行测试',
    target: 'npm test -- tests/stream.test.ts',
    duration: 2040,
    input: '$ npm test -- tests/stream.test.ts',
    output: '▶ stream replay\n  ✔ replays only events after the cursor (3.2ms)\n  ✔ keeps the cursor monotonic after reconnect (1.8ms)\n\n2 passing · 0 failing · 5.0ms',
    meta: '已批准',
  })
  setStep(port, sessionId, 3, 'done')
  await streamAssistant(
    port,
    sessionId,
    '修复与回归测试都通过了。关键变化是把重放游标从消息条数换成事件序号；旧运行记录仍能读取，因为兼容路径保留了 `messages.length` 的回退。\n\n下次断线重连只会补发游标之后的事件。',
    session.model,
  )
  port.appendItem(sessionId, {
    kind: 'notice',
    id: uid('msg'),
    ts: Date.now(),
    text: '2 个文件修改 · 2 条测试通过 · 变更已验证',
    tone: 'success',
  })
  finish(port, sessionId, session, {
    lastEvent: '测试通过 · 2 个文件',
    inputTokens: 2640,
    outputTokens: 980,
    contextDelta: 4200,
  })
  port.addActivity(sessionId, {
    id: uid('ev'),
    ts: Date.now(),
    kind: 'run',
    label: '本轮完成',
    detail: `${Math.round((Date.now() - startedAt) / 1000)}s · 测试通过`,
    status: 'done',
  })
}

async function runResearch(port: SimPort, sessionId: string, prompt: string, session: Session, startedAt: number) {
  const plan = port.getSession(sessionId)?.plan
  if (plan) {
    port.setPlan(sessionId, {
      ...plan,
      steps: plan.steps.map((step, index) => ({
        ...step,
        status: index === 0 ? 'done' : index === 1 ? 'active' : 'pending',
      })),
    })
  }
  await runTool(port, sessionId, {
    kind: 'web',
    label: '检索',
    target: 'agent harness 前端 · 运行可见性 · 审批交互',
    duration: 2400,
    sources: sourceList(),
    output: '读取 5 个来源 · 18 个页面片段 · 3 个来源可交叉验证',
  })
  await runTool(port, sessionId, {
    kind: 'read',
    label: '读取本地设计稿',
    target: 'docs/architecture.md',
    duration: 380,
    output: '界面由三层组成：工作区、执行流、运行观测。前端不持久化自己的运行事实，只保留可回放的视图状态。',
  })
  const sources = sourceList()
  setStep(port, sessionId, 1, 'done')
  setStep(port, sessionId, 2, 'active')
  await streamAssistant(
    port,
    sessionId,
    '参考实现里出现了三种不同的取舍：\n\n1. **Codex** 把等待做成时间线，工具调用、耗时和结果在同一列展开，用户始终知道运行在哪一步。\n2. **Claude Code** 把权限请求放在终端流里，不弹窗；批准之后上下文不中断。\n3. **opencode / OpenHands** 把终端与工作区当作一等视图，而不是设置里的附属页。\n\n共同点是：运行状态必须一直可见，审批必须保留上下文。差异在于导航密度和终端的位置。',
    session.model,
    sources.slice(0, 3),
  )
  setStep(port, sessionId, 2, 'done')
  setStep(port, sessionId, 3, 'active')
  port.appendItem(sessionId, {
    kind: 'artifact',
    id: uid('msg'),
    ts: Date.now(),
    title: 'Harness 信息架构建议',
    subtitle: '三栏骨架 · 运行事件 · 审批位置',
    path: 'artifacts/harness-ia.md',
    artifactKind: 'report',
    meta: 'Markdown · 12 KB',
  })
  await streamAssistant(
    port,
    sessionId,
    '落到我们的界面上，建议保留三栏、把审批提升为流内卡片、右侧常驻运行证据。终端不放进设置，而是作为可停靠的底部面板。这样「看运行」和「动手」在同一屏完成，不需要来回跳转。',
    session.model,
    sources.slice(3),
  )
  port.appendItem(sessionId, {
    kind: 'notice',
    id: uid('msg'),
    ts: Date.now(),
    text: '调研完成 · 5 个来源 · 生成 1 份报告',
    tone: 'success',
  })
  setStep(port, sessionId, 3, 'done')
  finish(port, sessionId, session, {
    lastEvent: '调研完成 · 5 个来源',
    inputTokens: 4820,
    outputTokens: 1680,
    contextDelta: 4600,
  })
  port.addActivity(sessionId, {
    id: uid('ev'),
    ts: Date.now(),
    kind: 'run',
    label: '本轮完成',
    detail: `${Math.round((Date.now() - startedAt) / 1000)}s · 5 个来源`,
    status: 'done',
  })
}

async function runSummary(port: SimPort, sessionId: string, prompt: string, session: Session, startedAt: number) {
  await runTool(port, sessionId, {
    kind: 'bash',
    label: '读取工作树',
    target: 'git status --short',
    duration: 540,
    input: '$ git status --short',
    output: ' M README.md\n M src/App.tsx\n M src/components/ChatStream.tsx\n M src/components/Composer.tsx\n M src/lib/events.ts\n M src/styles/tokens.css\n?? src/components/RunInspector.tsx',
    meta: '只读 · 自动放行',
  })
  setStep(port, sessionId, 0, 'done')
  setStep(port, sessionId, 1, 'active')
  await runTool(port, sessionId, {
    kind: 'bash',
    label: '读取 diff 统计',
    target: 'git diff --stat',
    duration: 460,
    input: '$ git diff --stat',
    output: ' 7 files changed, 164 insertions(+), 41 deletions(-)',
    meta: '只读 · 自动放行',
  })
  await streamAssistant(
    port,
    sessionId,
    '本轮共有 7 个文件变更，按风险分成三组：\n\n- **行为变更**：`Composer.tsx`、`RunInspector.tsx`，新增运行控制与观测面板。\n- **状态修复**：`events.ts` 的游标改为事件序号，`stream.test.ts` 补回归。\n- **样式与文档**：`tokens.css`、`README.md`，无运行时风险。\n\n未验证项只有一个：窄屏下的审批卡片还未在真机点过。',
    session.model,
  )
  setStep(port, sessionId, 1, 'done')
  setStep(port, sessionId, 2, 'active')
  port.appendItem(sessionId, {
    kind: 'artifact',
    id: uid('msg'),
    ts: Date.now(),
    title: '变更摘要 · 2026-11-14',
    subtitle: '7 个文件 · 3 组风险 · 1 个未验证项',
    path: 'artifacts/digest-2026-11-14.md',
    artifactKind: 'report',
    meta: 'Markdown · 6 KB',
  })
  port.appendItem(sessionId, {
    kind: 'notice',
    id: uid('msg'),
    ts: Date.now(),
    text: '摘要已写入 .harness/digest/2026-11-14.md',
    tone: 'success',
  })
  setStep(port, sessionId, 2, 'done')
  finish(port, sessionId, session, {
    lastEvent: '摘要已生成',
    inputTokens: 2180,
    outputTokens: 860,
    contextDelta: 3200,
  })
  port.addActivity(sessionId, {
    id: uid('ev'),
    ts: Date.now(),
    kind: 'run',
    label: '本轮完成',
    detail: `${Math.round((Date.now() - startedAt) / 1000)}s · 摘要已写入`,
    status: 'done',
  })
}
