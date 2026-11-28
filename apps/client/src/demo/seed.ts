import { modKey } from '../shared/platform'
import type {
  ActivityEvent,
  Automation,
  ChatItem,
  ContextSegment,
  FileChange,
  FileNode,
  Hook,
  Job,
  McpServer,
  ModelInfo,
  Notification,
  Project,
  Session,
  Skill,
  SubAgentRun,
  TerminalLine,
  UsageDay,
} from '../shared/types'

const now = Date.now()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

const diffLine = (
  type: FileChange['diff'][number]['type'],
  text: string,
  oldNo?: number,
  newNo?: number,
): FileChange['diff'][number] => ({ type, text, oldNo, newNo })

export const projectSeed: Project[] = [
  {
    id: 'harness',
    name: 'harness',
    path: 'G:\\work\\harness',
    branch: 'main',
    color: '#B9A48C',
    description: 'Agent harness · 本地优先',
    addedAt: now - 32 * DAY,
  },
  {
    id: 'packhub',
    name: 'packhub',
    path: 'G:\\work\\packhub',
    branch: 'feat/registry',
    color: '#8FB2E8',
    description: '组件注册表与预览服务',
    addedAt: now - 19 * DAY,
  },
  {
    id: 'site',
    name: 'site',
    path: 'G:\\work\\site',
    branch: 'main',
    color: '#9FC49A',
    description: '作品集与文档站',
    addedAt: now - 52 * DAY,
  },
]

const s1Messages: ChatItem[] = [
  {
    kind: 'user',
    id: 'm1-1',
    ts: now - 26 * MIN,
    text: '先不看后端。给 harness 做一个独立的前端：参照 Codex 和 DSH 的信息密度，但要有自己的视觉语言。会话、工具、审批、文件和任务都要能在界面里走通。',
    mentions: [{ id: 'mt-1', label: 'AGENTS.md', path: 'AGENTS.md', kind: 'file' }],
  },
  {
    kind: 'reasoning',
    id: 'm1-2',
    ts: now - 25 * MIN,
    text: '先确定工作台的三栏骨架：导航、会话、运行观测。视觉上避开纯黑加荧光绿，用暖炭色和琥珀色承载状态，不靠颜色堆叠信息。',
    durationSec: 9,
  },
  {
    kind: 'assistant',
    id: 'm1-3',
    ts: now - 24 * MIN,
    text: '我把界面拆成三个持续存在的层，而不是一组互相跳转的页面：\n\n- **工作区层**：项目、会话、搜索。任何时候都知道自己在哪个上下文里。\n- **执行层**：消息流里的工具、计划、审批、子代理，都是同一种「运行事件」的不同外形。\n- **观测层**：右侧常驻的运行面板，放轨迹、文件、变更和上下文占用。\n\n先建立设计令牌和壳层，再让每种运行事件都有对应的组件。',
    model: 'deepseek-v4.1-flash',
  },
  {
    kind: 'plan',
    id: 'm1-4',
    ts: now - 23 * MIN,
    plan: {
      id: 'plan-s1',
      title: '前端工作台 · 第一版',
      steps: [
        { id: 'p1', text: '建立设计令牌与三栏壳层', status: 'done' },
        { id: 'p2', text: '实现会话流、工具卡片与流式输出', status: 'done' },
        { id: 'p3', text: '接入审批、计划与子代理状态', status: 'done' },
        { id: 'p4', text: '补齐文件、任务、用量与设置', status: 'active' },
        { id: 'p5', text: '视觉回归与窄屏适配', status: 'pending' },
      ],
    },
  },
  {
    kind: 'tool',
    id: 'm1-5',
    ts: now - 22 * MIN,
    tool: {
      id: 't1',
      kind: 'read',
      label: '读取项目规则',
      target: 'AGENTS.md',
      status: 'done',
      startedAt: now - 22 * MIN,
      endedAt: now - 22 * MIN + 420,
      output: '## Harness 开发边界\n\n这是独立 Agent Harness。内核、模型适配、工具、权限、会话与运行生命周期属于此仓库……\n\n- 子代理负责实现，主代理负责定任务、分活、验收和最终判断。\n- 新行为最多配一条测试；不为已有行为补测。\n- 每个能跑的状态提交一次。',
    },
  },
  {
    kind: 'tool',
    id: 'm1-6',
    ts: now - 21 * MIN,
    tool: {
      id: 't2',
      kind: 'glob',
      label: '扫描前端目录',
      target: 'clients/web/src/**/*.{ts,tsx,css}',
      status: 'done',
      startedAt: now - 21 * MIN,
      endedAt: now - 21 * MIN + 260,
      output: '42 个文件\n\nsrc/main.tsx\nsrc/App.tsx\nsrc/components/SessionSidebar.tsx\nsrc/components/ChatStream.tsx\nsrc/components/Composer.tsx\nsrc/components/RunInspector.tsx\nsrc/lib/events.ts\nsrc/lib/store.ts\nsrc/styles/tokens.css\n…',
    },
  },
  {
    kind: 'assistant',
    id: 'm1-7',
    ts: now - 20 * MIN,
    text: '现有原型的问题不是缺页面，而是运行状态没有被同一种语言表达：工具调用在一处、审批在弹窗里、文件变更在另一个页面。我把它们收进同一张事件卡片——状态、目标、耗时、结果——再按信息密度展开。\n\n输入框需要同时承载模型、推理强度、权限模式和计划模式。把它们压进底栏，不再单独开设置页。',
  },
  {
    kind: 'tool',
    id: 'm1-8',
    ts: now - 17 * MIN,
    tool: {
      id: 't3',
      kind: 'edit',
      label: '编辑',
      target: 'src/components/Composer.tsx',
      status: 'done',
      startedAt: now - 17 * MIN,
      endedAt: now - 17 * MIN + 1240,
      meta: '+18 −6',
      diff: [
        diffLine('hunk', '@@ -41,12 +41,24 @@ export function Composer() {'),
        diffLine('ctx', '  return ('),
        diffLine('ctx', '    <div className="composer">'),
        diffLine('add', '      <div className="composer-context">'),
        diffLine('add', '        {mentions.map(renderMention)}'),
        diffLine('add', '      </div>'),
        diffLine('del', '      <textarea className="input" />'),
        diffLine('add', '      <textarea'),
        diffLine('add', '        className="input"'),
        diffLine('add', '        placeholder="给 Harness 下达任务…"'),
        diffLine('add', '        onKeyDown={submitOnEnter}'),
        diffLine('add', '      />'),
        diffLine('ctx', '      <div className="composer-bar">'),
        diffLine('add', '        <PlanToggle />'),
        diffLine('add', '        <ModelPicker />'),
        diffLine('add', '        <PermissionChip />'),
        diffLine('del', '        <SendButton />'),
        diffLine('add', '        <RunButton status={status} />'),
        diffLine('ctx', '      </div>'),
        diffLine('ctx', '    </div>'),
        diffLine('ctx', '  )'),
        diffLine('ctx', '}'),
      ],
    },
  },
  {
    kind: 'tool',
    id: 'm1-9',
    ts: now - 14 * MIN,
    tool: {
      id: 't4',
      kind: 'bash',
      label: '运行类型检查',
      target: 'npm run check',
      status: 'done',
      startedAt: now - 14 * MIN,
      endedAt: now - 14 * MIN + 1840,
      meta: '已批准 · 始终允许',
      input: '$ npm run check',
      output: '> tsc --noEmit\n\n✓ 0 errors · 1.24s',
    },
  },
  {
    kind: 'tool',
    id: 'm1-10',
    ts: now - 11 * MIN,
    tool: {
      id: 't5',
      kind: 'subagent',
      label: '子智能体',
      target: 'layout-auditor',
      agentName: 'layout-auditor',
      status: 'done',
      startedAt: now - 11 * MIN,
      endedAt: now - 8 * MIN,
      progress: 100,
      meta: '3 档视口',
      detail: '检查 1440 / 1024 / 768 三档布局：侧栏在 1024 以下折叠，右面板改为抽屉；1440 下消息列宽度 820px。',
    },
  },
  {
    kind: 'tool',
    id: 'm1-11',
    ts: now - 8 * MIN,
    tool: {
      id: 't6',
      kind: 'web',
      label: '调研同类工作台',
      target: 'agent harness 前端的信息架构',
      status: 'done',
      startedAt: now - 8 * MIN,
      endedAt: now - 7 * MIN,
      sources: [
        { title: 'Introducing Codex', url: 'https://openai.com/index/introducing-codex/', domain: 'openai.com' },
        { title: 'DeepSeek Harness', url: 'https://github.com/deepseek-ai', domain: 'github.com' },
        { title: 'OpenCode — AI coding agent', url: 'https://github.com/sst/opencode', domain: 'github.com' },
        { title: 'OpenHands', url: 'https://github.com/All-Hands-AI/OpenHands', domain: 'github.com' },
      ],
      output: '4 个来源 · 已读取 18 个页面片段',
    },
  },
  {
    kind: 'assistant',
    id: 'm1-12',
    ts: now - 7 * MIN,
    text: '参考实现里最值得保留的三件事：Codex 的「运行时间线」把等待变得可解释；DSH 的常驻状态让模型、模式、后台任务始终可见；opencode 把终端当作一等公民而不是附件。\n\n我们保留三栏，但把审批提升为流内的一等卡片，而不是弹窗——它会打断阅读，但不会打断上下文。右侧观测面板只做一件事：把当前这次运行的证据摊开。',
    citations: [
      { title: 'Introducing Codex', url: 'https://openai.com/index/introducing-codex/', domain: 'openai.com' },
      { title: 'OpenCode — AI coding agent', url: 'https://github.com/sst/opencode', domain: 'github.com' },
    ],
  },
  {
    kind: 'artifact',
    id: 'm1-13',
    ts: now - 5 * MIN,
    title: '会话流组件预览',
    subtitle: '工具卡片 · 审批卡片 · 计划进度',
    path: 'artifacts/session-flow.html',
    artifactKind: 'page',
    meta: 'HTML · 28 KB',
  },
  {
    kind: 'notice',
    id: 'm1-14',
    ts: now - 5 * MIN,
    text: '已修改 3 个文件 · 创建检查点 checkpoint-14-32',
    tone: 'success',
  },
  {
    kind: 'assistant',
    id: 'm1-15',
    ts: now - 4 * MIN,
    text: `第一版壳层已经可运行。下一步是把右侧观测面板接到真实运行事件，并补齐窄屏下的折叠逻辑。你可以直接在左侧切换视图，或用 \`${modKey('K')}\` 打开命令面板。`,
  },
]

const s2Messages: ChatItem[] = [
  {
    kind: 'user',
    id: 'm2-1',
    ts: now - 42 * MIN,
    text: '重连之后最后一段内容会重复出现。修一下，并补一条回归测试。',
  },
  {
    kind: 'assistant',
    id: 'm2-2',
    ts: now - 41 * MIN,
    text: '定位到重放游标用的是「消息数量」而不是「事件序号」。断线重连时最后一个事件被重放两次。先跑现有测试确认基线。',
  },
  {
    kind: 'tool',
    id: 'm2-3',
    ts: now - 39 * MIN,
    tool: {
      id: 't7',
      kind: 'grep',
      label: '搜索重放逻辑',
      target: 'replay|cursor|lastEvent',
      status: 'done',
      startedAt: now - 39 * MIN,
      endedAt: now - 39 * MIN + 610,
      output: 'src/lib/events.ts:88  const cursor = messages.length\nsrc/lib/events.ts:142 replaySince(cursor)\ntests/stream.test.ts:31  expect(items).toHaveLength(3)',
    },
  },
  {
    kind: 'tool',
    id: 'm2-4',
    ts: now - 36 * MIN,
    tool: {
      id: 't8',
      kind: 'read',
      label: '读取',
      target: 'src/lib/events.ts',
      status: 'done',
      startedAt: now - 36 * MIN,
      endedAt: now - 36 * MIN + 380,
      output: 'export function replaySince(cursor: number) {\n  return events.filter((event) => event.seq > cursor)\n}\n\nexport function cursorFor(session: Session) {\n  return session.messages.length',
    },
  },
  {
    kind: 'plan',
    id: 'm2-5',
    ts: now - 34 * MIN,
    plan: {
      id: 'plan-s2',
      title: '修复重连重放',
      steps: [
        { id: 'r1', text: '确认重放游标来源', status: 'done' },
        { id: 'r2', text: '改为事件序号并保留兼容读取', status: 'done' },
        { id: 'r3', text: '补齐回归测试', status: 'done' },
        { id: 'r4', text: '运行测试套件确认', status: 'active' },
      ],
    },
  },
  {
    kind: 'approval',
    id: 'm2-6',
    ts: now - 3 * MIN,
    approval: {
      id: 'ap-s2',
      title: '运行测试套件',
      toolKind: 'bash',
      reason: '命令会执行项目脚本并写入测试缓存，需要你的批准。',
      detail: '工作目录 G:\\work\\harness',
      command: 'npm test -- tests/stream.test.ts',
      risk: 'low',
      status: 'pending',
    },
  },
]

const s3Messages: ChatItem[] = [
  {
    kind: 'user',
    id: 'm3-1',
    ts: now - 26 * HOUR,
    text: '给 MCP 工具加权限分层：只读工具自动放行，写入和网络请求必须走审批。',
  },
  {
    kind: 'assistant',
    id: 'm3-2',
    ts: now - 26 * HOUR + 2 * MIN,
    text: '按工具声明的副作用等级分三档：`read` 直接执行，`write` 走一次审批，`network` 每次确认。MCP 服务器可以在配置里覆盖默认等级。',
  },
  {
    kind: 'tool',
    id: 'm3-3',
    ts: now - 26 * HOUR + 4 * MIN,
    tool: {
      id: 't9',
      kind: 'mcp',
      label: 'MCP · filesystem',
      target: 'read_file',
      status: 'done',
      startedAt: now - 26 * HOUR + 4 * MIN,
      endedAt: now - 26 * HOUR + 4 * MIN + 220,
      meta: '自动放行 · 只读',
    },
  },
  {
    kind: 'approval',
    id: 'm3-4',
    ts: now - 25 * HOUR,
    approval: {
      id: 'ap-s3',
      title: 'MCP 工具请求写入',
      toolKind: 'mcp',
      reason: 'filesystem.write_file 会修改工作区外的路径。',
      detail: 'C:\\Users\\李孝在\\.harness\\mcp\\cache.json',
      command: 'filesystem.write_file',
      risk: 'high',
      status: 'denied',
      resolvedAt: now - 25 * HOUR + 40_000,
    },
  },
  {
    kind: 'assistant',
    id: 'm3-5',
    ts: now - 25 * HOUR + 1 * MIN,
    text: '已拒绝越界写入，并保留了一条策略：MCP 服务器不能写入工作区之外的路径。继续完成权限层的合并。',
  },
]

const s4Messages: ChatItem[] = [
  {
    kind: 'user',
    id: 'm4-1',
    ts: now - 2 * DAY,
    text: '用量面板要能回答三个问题：钱花在哪个模型上、哪个工具最耗时、上下文什么时候开始失控。',
  },
  {
    kind: 'assistant',
    id: 'm4-2',
    ts: now - 2 * DAY + 40_000,
    text: '面板按「成本 / 延迟 / 上下文」三组指标组织。主图只画每日输入和输出，模型与工具放到排行榜；上下文占用用单条刻度，不做仪表盘。',
  },
]

export const sessionSeed: Session[] = [
  {
    id: 's1',
    projectId: 'harness',
    title: '前端信息架构与视觉语言',
    createdAt: now - 2 * HOUR,
    updatedAt: now - 4 * MIN,
    pinned: true,
    status: 'idle',
    messages: s1Messages,
    plan: {
      id: 'plan-s1',
      title: '前端工作台 · 第一版',
      steps: [
        { id: 'p1', text: '建立设计令牌与三栏壳层', status: 'done' },
        { id: 'p2', text: '实现会话流、工具卡片与流式输出', status: 'done' },
        { id: 'p3', text: '接入审批、计划与子代理状态', status: 'done' },
        { id: 'p4', text: '补齐文件、任务、用量与设置', status: 'active' },
        { id: 'p5', text: '视觉回归与窄屏适配', status: 'pending' },
      ],
    },
    changes: [
      {
        path: 'src/styles/tokens.css',
        status: 'M',
        additions: 42,
        deletions: 8,
        diff: [
          diffLine('hunk', '@@ -1,8 +1,34 @@'),
          diffLine('del', ':root { --bg: #0a0a0a; --fg: #ffffff; }'),
          diffLine('add', ':root {'),
          diffLine('add', '  --bg-app: #0a0a0b;'),
          diffLine('add', '  --bg-panel: #0f1012;'),
          diffLine('add', '  --text: #edebe6;'),
          diffLine('add', '  --text-2: #a7a49d;'),
          diffLine('add', '  --accent: #e8a46b;'),
          diffLine('add', '}'),
          diffLine('ctx', ''),
          diffLine('add', '[data-theme="light"] {'),
          diffLine('add', '  --bg-app: #f4f2ed;'),
          diffLine('add', '  --text: #1b1a18;'),
          diffLine('add', '}'),
        ],
      },
      {
        path: 'src/components/Composer.tsx',
        status: 'M',
        additions: 18,
        deletions: 6,
        diff: [
          diffLine('hunk', '@@ -41,12 +41,24 @@ export function Composer() {'),
          diffLine('ctx', '  return ('),
          diffLine('del', '    <div className="composer legacy">'),
          diffLine('del', '      <textarea className="input" />'),
          diffLine('del', '      <div className="composer-bar">'),
          diffLine('del', '        <SendButton />'),
          diffLine('del', '      </div>'),
          diffLine('del', '    </div>'),
          diffLine('add', '    <div className="composer">'),
          diffLine('add', '      <ContextChips />'),
          diffLine('add', '      <textarea onKeyDown={submitOnEnter} />'),
          diffLine('add', '      <div className="composer-bar">'),
          diffLine('add', '        <PlanToggle />'),
          diffLine('add', '        <ModelPicker />'),
          diffLine('add', '        <PermissionChip />'),
          diffLine('add', '        <RunButton status={status} />'),
          diffLine('add', '      </div>'),
          diffLine('add', '    </div>'),
          diffLine('ctx', '  )'),
          diffLine('ctx', '}'),
        ],
      },
      {
        path: 'src/components/RunInspector.tsx',
        status: 'A',
        additions: 126,
        deletions: 0,
        diff: [
          diffLine('hunk', '@@ -0,0 +1,18 @@'),
          diffLine('add', 'export function RunInspector() {'),
          diffLine('add', '  const [tab, setTab] = useState("activity")'),
          diffLine('add', '  return ('),
          diffLine('add', '    <aside className="inspector">'),
          diffLine('add', '      <Tabs value={tab} onChange={setTab} />'),
          diffLine('add', '      <ActivityTab />'),
          diffLine('add', '    </aside>'),
          diffLine('add', '  )'),
          diffLine('add', '}'),
        ],
      },
    ],
    model: 'deepseek-v4.1-flash',
    effort: 'high',
    permission: 'ask',
    tokens: { input: 18420, output: 4310 },
    contextUsed: 42100,
    contextWindow: 200000,
    checkpoint: 'checkpoint-14-32',
    lastEvent: '完成 3 个文件修改',
    autoApproved: ['npm run check'],
  },
  {
    id: 's2',
    projectId: 'harness',
    title: '修复流式输出在重连后重复',
    createdAt: now - 3 * HOUR,
    updatedAt: now - 3 * MIN,
    pinned: false,
    status: 'waiting',
    messages: s2Messages,
    plan: {
      id: 'plan-s2',
      title: '修复重连重放',
      steps: [
        { id: 'r1', text: '确认重放游标来源', status: 'done' },
        { id: 'r2', text: '改为事件序号并保留兼容读取', status: 'done' },
        { id: 'r3', text: '补齐回归测试', status: 'done' },
        { id: 'r4', text: '运行测试套件确认', status: 'active' },
      ],
    },
    changes: [
      {
        path: 'src/lib/events.ts',
        status: 'M',
        additions: 11,
        deletions: 4,
        diff: [
          diffLine('hunk', '@@ -84,10 +84,17 @@ export function cursorFor(session: Session) {'),
          diffLine('del', '  return session.messages.length'),
          diffLine('add', '  return session.events.at(-1)?.seq ?? 0'),
          diffLine('ctx', '}'),
          diffLine('add', ''),
          diffLine('add', 'export function replaySince(seq: number) {'),
          diffLine('add', '  return events.filter((event) => event.seq > seq)'),
          diffLine('add', '}'),
        ],
      },
      {
        path: 'tests/stream.test.ts',
        status: 'M',
        additions: 24,
        deletions: 1,
        diff: [
          diffLine('hunk', '@@ -28,6 +28,29 @@ describe("stream replay", () => {'),
          diffLine('ctx', '  it("reconnects once", () => {'),
          diffLine('add', '    const first = replaySince(0)'),
          diffLine('add', '    const second = replaySince(first.at(-1)!.seq)'),
          diffLine('add', '    expect(second).toHaveLength(0)'),
          diffLine('ctx', '  })'),
        ],
      },
    ],
    model: 'deepseek-v4.1-flash',
    effort: 'medium',
    permission: 'ask',
    tokens: { input: 9120, output: 2260 },
    contextUsed: 24600,
    contextWindow: 200000,
    checkpoint: 'checkpoint-14-21',
    lastEvent: '等待批准 · npm test',
  },
  {
    id: 's3',
    projectId: 'harness',
    title: '为 MCP 工具加权限分层',
    createdAt: now - 28 * HOUR,
    updatedAt: now - 25 * HOUR,
    pinned: false,
    status: 'idle',
    messages: s3Messages,
    changes: [
      {
        path: '.harness/permissions.yml',
        status: 'M',
        additions: 16,
        deletions: 2,
        diff: [
          diffLine('hunk', '@@ -1,4 +1,18 @@'),
          diffLine('ctx', 'mcp:'),
          diffLine('add', '  default: ask'),
          diffLine('add', '  overrides:'),
          diffLine('add', '    filesystem.read_file: allow'),
          diffLine('add', '    filesystem.write_file: ask'),
          diffLine('add', '    network.*: ask'),
          diffLine('del', '  default: allow'),
        ],
      },
      {
        path: 'src/domain/permissions.ts',
        status: 'M',
        additions: 38,
        deletions: 12,
        diff: [
          diffLine('hunk', '@@ -12,8 +12,14 @@ export type RiskLevel = "read" | "write" | "network"'),
          diffLine('add', 'export function requiresApproval(tool: McpTool) {'),
          diffLine('add', '  return tool.risk !== "read"'),
          diffLine('add', '}'),
        ],
      },
    ],
    model: 'deepseek-v4.1-flash',
    effort: 'high',
    permission: 'auto',
    tokens: { input: 15600, output: 3120 },
    contextUsed: 33800,
    contextWindow: 200000,
    checkpoint: 'checkpoint-13-04',
    lastEvent: '拒绝越界写入',
  },
  {
    id: 's4',
    projectId: 'harness',
    title: '用量面板：按模型与工具拆分',
    createdAt: now - 2 * DAY,
    updatedAt: now - 2 * DAY,
    pinned: false,
    status: 'idle',
    messages: s4Messages,
    model: 'deepseek-v4.1-pro',
    effort: 'medium',
    permission: 'auto',
    tokens: { input: 6400, output: 1880 },
    contextUsed: 12400,
    contextWindow: 1000000,
    changes: [],
  },
  {
    id: 's5',
    projectId: 'harness',
    title: '初始化仓库规则与技能',
    createdAt: now - 3 * DAY,
    updatedAt: now - 3 * DAY,
    pinned: true,
    status: 'idle',
    messages: [
      {
        kind: 'user',
        id: 'm5-1',
        ts: now - 3 * DAY,
        text: '把项目规则、常用技能和三个钩子初始化好。',
      },
      {
        kind: 'assistant',
        id: 'm5-2',
        ts: now - 3 * DAY + 30_000,
        text: '已生成 `AGENTS.md`、启用 5 个技能，并注册三个钩子：编辑后格式化、提交前检查、危险命令拦截。',
      },
    ],
    model: 'deepseek-v4.1-flash',
    effort: 'low',
    permission: 'auto',
    tokens: { input: 3200, output: 900 },
    contextUsed: 8600,
    contextWindow: 200000,
    changes: [],
  },
  {
    id: 's6',
    projectId: 'packhub',
    title: '组件注册表的搜索路径',
    createdAt: now - 8 * HOUR,
    updatedAt: now - 7 * HOUR,
    pinned: false,
    status: 'idle',
    messages: [
      {
        kind: 'user',
        id: 'm6-1',
        ts: now - 8 * HOUR,
        text: '搜索不到刚发布的组件，帮我看看索引是不是没刷新。',
      },
      {
        kind: 'assistant',
        id: 'm6-2',
        ts: now - 7 * HOUR,
        text: '索引写入成功，但查询只匹配了 `name`，没有匹配 `aliases`。补上别名索引后即可命中。',
      },
    ],
    model: 'deepseek-v4.1-flash',
    effort: 'medium',
    permission: 'ask',
    tokens: { input: 4200, output: 1100 },
    contextUsed: 11200,
    contextWindow: 200000,
    changes: [],
  },
  {
    id: 's7',
    projectId: 'site',
    title: '重写首页的排版节奏',
    createdAt: now - 6 * DAY,
    updatedAt: now - 6 * DAY,
    pinned: false,
    status: 'idle',
    messages: [],
    model: 'deepseek-v4.1-flash',
    effort: 'low',
    permission: 'ask',
    tokens: { input: 0, output: 0 },
    contextUsed: 0,
    contextWindow: 200000,
    changes: [],
  },
]

export const contextSeed: ContextSegment[] = [
  { id: 'c1', label: '系统提示', tokens: 3400, color: '#8FB2E8', description: 'Harness 身份、工具协议与输出约束' },
  { id: 'c2', label: '工具定义', tokens: 8600, color: '#B8A2E8', description: '12 个内置工具 · 4 个 MCP 工具' },
  { id: 'c3', label: '项目规则', tokens: 2800, color: '#E8A46B', description: 'AGENTS.md · 2 个项目级规则文件' },
  { id: 'c4', label: '对话历史', tokens: 21400, color: '#86C29A', description: '16 条消息 · 9 个工具结果' },
  { id: 'c5', label: '文件快照', tokens: 5900, color: '#E0AF68', description: '7 个读取过的文件' },
]

export const activitySeed: ActivityEvent[] = [
  { id: 'a1', ts: now - 26 * MIN, kind: 'run', label: '开始运行', detail: 'deepseek-v4.1-flash · 高推理', status: 'done' },
  { id: 'a2', ts: now - 25 * MIN, kind: 'plan', label: '生成 5 步计划', durationMs: 12400, status: 'done' },
  { id: 'a3', ts: now - 22 * MIN, kind: 'tool', label: '读取 AGENTS.md', durationMs: 420, status: 'done' },
  { id: 'a4', ts: now - 21 * MIN, kind: 'tool', label: '扫描 42 个文件', durationMs: 260, status: 'done' },
  { id: 'a5', ts: now - 17 * MIN, kind: 'tool', label: '编辑 Composer.tsx', detail: '+18 −6', durationMs: 1240, status: 'done' },
  { id: 'a6', ts: now - 14 * MIN, kind: 'approval', label: '批准 npm run check', detail: '始终允许', status: 'done' },
  { id: 'a7', ts: now - 14 * MIN, kind: 'tool', label: '类型检查通过', durationMs: 1840, status: 'done' },
  { id: 'a8', ts: now - 11 * MIN, kind: 'subagent', label: 'layout-auditor 完成审查', detail: '3 个视口 · 12.8k tokens', durationMs: 172000, status: 'done' },
  { id: 'a9', ts: now - 8 * MIN, kind: 'tool', label: '检索 4 个来源', durationMs: 5200, status: 'done' },
  { id: 'a10', ts: now - 5 * MIN, kind: 'system', label: '创建检查点 checkpoint-14-32', status: 'done' },
  { id: 'a11', ts: now - 4 * MIN, kind: 'run', label: '本轮完成', detail: '22.7k tokens · 4m 22s', status: 'done' },
]

export const jobSeed: Job[] = [
  {
    id: 'j1',
    title: '审查设置页的信息密度',
    kind: 'subagent',
    status: 'running',
    agent: 'layout-auditor',
    startedAt: now - 4 * MIN,
    durationSec: 252,
    tokens: 12800,
    progress: 62,
    detail: '正在检查 1440 / 1024 / 768 三档布局',
    sessionId: 's1',
    startedLabel: '4 分钟前',
  },
  {
    id: 'j2',
    title: '为 session-store 补回归测试',
    kind: 'subagent',
    status: 'running',
    agent: 'test-writer',
    startedAt: now - 98_000,
    durationSec: 98,
    tokens: 6400,
    progress: 31,
    detail: '读取 tests/ 目录，生成 3 条用例',
    sessionId: 's2',
    startedLabel: '1 分钟前',
  },
  {
    id: 'j3',
    title: '生成昨日变更摘要',
    kind: 'automation',
    status: 'done',
    agent: 'daily-digest',
    startedAt: now - 12 * HOUR,
    durationSec: 74,
    tokens: 4200,
    progress: 100,
    detail: '3 个提交 · 12 个文件 · 写入 .harness/digest.md',
    startedLabel: '昨天 18:00',
  },
  {
    id: 'j4',
    title: '索引 docs/ 目录',
    kind: 'background',
    status: 'failed',
    agent: 'ripgrep',
    startedAt: now - 2 * HOUR,
    durationSec: 3,
    tokens: 0,
    progress: 0,
    detail: 'ripgrep exited 2 · 路径包含不可读链接',
    startedLabel: '2 小时前',
  },
  {
    id: 'j5',
    title: '每日仓库巡检',
    kind: 'automation',
    status: 'done',
    agent: 'repo-sweep',
    startedAt: now - 5 * HOUR,
    durationSec: 210,
    tokens: 18600,
    progress: 100,
    detail: '发现 2 个过期依赖，已写入报告',
    startedLabel: '今天 09:00',
  },
  {
    id: 'j6',
    title: '扫描 MCP 工具定义',
    kind: 'subagent',
    status: 'done',
    agent: 'api-scout',
    startedAt: now - 6 * HOUR,
    durationSec: 188,
    tokens: 9200,
    progress: 100,
    detail: '4 个服务器 · 36 个工具 · 生成权限矩阵',
    startedLabel: '今天 08:02',
  },
]

export const subAgentSeed: SubAgentRun[] = [
  {
    id: 'sa1',
    name: 'layout-auditor',
    role: '视觉审查',
    model: 'deepseek-v4.1-flash',
    status: 'running',
    progress: 62,
    tokens: 12800,
    task: '逐档检查三栏布局、信息密度与焦点顺序',
    startedAt: now - 4 * MIN,
    step: '正在检查 1024px 下的右面板',
    parentId: 's1',
  },
  {
    id: 'sa2',
    name: 'test-writer',
    role: '测试生成',
    model: 'deepseek-v4.1-pro',
    status: 'running',
    progress: 31,
    tokens: 6400,
    task: '为 session-store 的重连与恢复路径补回归测试',
    startedAt: now - 98_000,
    step: '正在读取 tests/stream.test.ts',
    parentId: 's2',
  },
  {
    id: 'sa3',
    name: 'api-scout',
    role: '接口侦察',
    model: 'deepseek-v4.1-flash',
    status: 'done',
    progress: 100,
    tokens: 9200,
    task: '扫描 MCP 工具定义并生成权限矩阵',
    startedAt: now - 6 * HOUR,
    step: '已提交 36 个工具的风险分级',
  },
  {
    id: 'sa4',
    name: 'doc-reader',
    role: '文档阅读',
    model: 'deepseek-v4.1-flash',
    status: 'queued',
    progress: 0,
    tokens: 0,
    task: '读取 docs/ 下的协议文档并建立索引',
    startedAt: now,
    step: '等待 worker 空位',
  },
]

export const automationSeed: Automation[] = [
  {
    id: 'au1',
    name: '每日仓库巡检',
    schedule: '每天 09:00',
    description: '检查依赖、测试与未提交变更，把摘要写进日报。',
    enabled: true,
    lastRun: '今天 09:00',
    nextRun: '明天 09:00',
    runs: 23,
    tone: 'success',
  },
  {
    id: 'au2',
    name: 'PR 变更摘要',
    schedule: '每个 PR 打开时',
    description: '读取 diff，生成变更说明与风险提示，作为评论发出。',
    enabled: true,
    lastRun: '2 小时前',
    nextRun: '下一个 PR',
    runs: 41,
    tone: 'info',
  },
  {
    id: 'au3',
    name: '依赖安全审计',
    schedule: '每周一 08:00',
    description: '扫描 lockfile，标记已知漏洞与被弃用的包。',
    enabled: false,
    lastRun: '上周一 08:00',
    nextRun: '已暂停',
    runs: 6,
    tone: 'warning',
  },
  {
    id: 'au4',
    name: '夜间全量测试',
    schedule: '每天 02:00',
    description: '在干净工作树中跑完整测试，失败时附上首个失败用例。',
    enabled: true,
    lastRun: '今天 02:00',
    nextRun: '明天 02:00',
    runs: 18,
    tone: 'success',
  },
]

export const mcpSeed: McpServer[] = [
  {
    id: 'mcp-fs',
    name: 'filesystem',
    transport: 'stdio',
    status: 'connected',
    tools: ['read_file', 'write_file', 'list_directory', 'search_files', 'move_file', 'get_file_info'],
    resources: 3,
    prompts: 2,
    version: '0.6.2',
    description: '工作区文件读取与受控写入',
    command: 'npx -y @modelcontextprotocol/server-filesystem G:\\work\\harness',
  },
  {
    id: 'mcp-gh',
    name: 'github',
    transport: 'http',
    status: 'connected',
    tools: [
      'search_repositories',
      'get_issue',
      'list_pull_requests',
      'get_pull_request_diff',
      'create_issue',
      'create_pull_request',
      'list_commits',
      'get_file_contents',
      'search_code',
      'list_branches',
      'get_workflow_run',
      'list_releases',
      'get_user',
      'create_review',
    ],
    resources: 0,
    prompts: 4,
    version: '1.4.0',
    description: '仓库、Issue、PR 与 Actions',
    command: 'https://mcp.github.com/mcp',
  },
  {
    id: 'mcp-pw',
    name: 'playwright',
    transport: 'stdio',
    status: 'error',
    tools: ['browser_navigate', 'browser_click', 'browser_snapshot', 'browser_take_screenshot', 'browser_evaluate'],
    resources: 0,
    prompts: 0,
    version: '0.3.1',
    description: '浏览器自动化与截图',
    lastError: "browserType.launch: Executable doesn't exist at C:\\ms-playwright\\chromium-1208",
    command: 'npx -y @playwright/mcp',
  },
  {
    id: 'mcp-pg',
    name: 'postgres',
    transport: 'stdio',
    status: 'disabled',
    tools: ['query', 'list_tables', 'describe_table', 'list_schemas', 'explain'],
    resources: 5,
    prompts: 1,
    version: '0.2.0',
    description: '只读数据库查询',
    command: 'npx -y @modelcontextprotocol/server-postgres',
  },
  {
    id: 'mcp-linear',
    name: 'linear',
    transport: 'sse',
    status: 'connected',
    tools: ['list_issues', 'get_issue', 'create_issue', 'update_issue', 'list_projects', 'list_teams', 'search', 'add_comment'],
    resources: 2,
    prompts: 3,
    version: '1.1.2',
    description: 'Issue 与项目追踪',
    command: 'https://mcp.linear.app/sse',
  },
]

export const skillSeed: Skill[] = [
  {
    id: 'sk1',
    name: 'ui-ux-pro-max',
    description: '界面设计、信息架构、动效与无障碍审查。',
    command: '/ui-designer',
    enabled: true,
    source: '~/.dsh/skills/ui-ux-pro-max',
    updatedAt: '今天',
    category: '设计',
    uses: 68,
  },
  {
    id: 'sk2',
    name: 'frontend-design',
    description: '从需求直接产出可运行的前端页面与组件。',
    command: '/frontend',
    enabled: true,
    source: '~/.dsh/skills/frontend-design',
    updatedAt: '昨天',
    category: '实现',
    uses: 42,
  },
  {
    id: 'sk3',
    name: 'writing-plans',
    description: '把模糊任务拆成可验证的执行计划。',
    command: '/plan',
    enabled: true,
    source: '~/.dsh/skills/writing-plans',
    updatedAt: '3 天前',
    category: '协作',
    uses: 35,
  },
  {
    id: 'sk4',
    name: 'verify-change',
    description: '运行类型检查、测试与构建，给出证据链。',
    command: '/verify',
    enabled: true,
    source: '~/.dsh/skills/verify-change',
    updatedAt: '5 天前',
    category: '质量',
    uses: 57,
  },
  {
    id: 'sk5',
    name: 'review-diff',
    description: '按风险等级审查 diff，指出缺失的测试与边界。',
    command: '/review',
    enabled: true,
    source: '~/.dsh/skills/review-diff',
    updatedAt: '1 周前',
    category: '质量',
    uses: 29,
  },
  {
    id: 'sk6',
    name: 'web-research',
    description: '多来源检索、引用与证据分级。',
    command: '/research',
    enabled: false,
    source: '~/.dsh/skills/web-research',
    updatedAt: '2 周前',
    category: '研究',
    uses: 16,
  },
  {
    id: 'sk7',
    name: 'mcp-builder',
    description: '生成并验证 MCP 服务器的工具定义。',
    command: '/mcp',
    enabled: false,
    source: '~/.dsh/skills/mcp-builder',
    updatedAt: '3 周前',
    category: '集成',
    uses: 8,
  },
]

export const hookSeed: Hook[] = [
  {
    id: 'hk1',
    name: '编辑后格式化',
    event: 'PostToolUse · edit',
    action: 'prettier --write $FILE',
    enabled: true,
    lastRun: '4 分钟前',
    description: '每次编辑后按项目配置格式化，失败不阻断。',
  },
  {
    id: 'hk2',
    name: '提交前检查',
    event: 'PreToolUse · bash',
    action: '匹配 git commit → npm run check',
    enabled: true,
    lastRun: '昨天',
    description: '提交前先跑类型检查，失败则阻止命令。',
  },
  {
    id: 'hk3',
    name: '危险命令拦截',
    event: 'PreToolUse · bash',
    action: '匹配 rm -rf / format / del /s',
    enabled: true,
    lastRun: '3 天前',
    description: '命中模式时强制人工审批，不能使用始终允许。',
  },
  {
    id: 'hk4',
    name: '会话结束导出',
    event: 'Stop',
    action: '写入 .harness/digest/{date}.md',
    enabled: false,
    lastRun: '已暂停',
    description: '运行结束后把变更、用量与未决问题写入日报。',
  },
]

export const modelSeed: ModelInfo[] = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek V4.1 Flash',
    provider: 'DeepSeek',
    context: 200000,
    priceIn: 0.14,
    priceOut: 0.28,
    enabled: true,
    isDefault: true,
    latency: '1.2s',
    note: '日常实现与工具调用',
  },
  {
    id: 'deepseek-v4.1-pro',
    name: 'DeepSeek V4.1 Pro',
    provider: 'DeepSeek',
    context: 1000000,
    priceIn: 0.55,
    priceOut: 2.19,
    enabled: true,
    latency: '2.8s',
    note: '长上下文与复杂规划',
  },
  {
    id: 'gpt-5.2-codex',
    name: 'GPT-5.2 Codex',
    provider: 'OpenAI',
    context: 400000,
    priceIn: 1.25,
    priceOut: 10,
    enabled: true,
    latency: '1.8s',
    note: '需要 OpenAI 账号',
  },
  {
    id: 'claude-sonnet-4.6',
    name: 'Claude Sonnet 4.6',
    provider: 'Anthropic',
    context: 300000,
    priceIn: 3,
    priceOut: 15,
    enabled: false,
    latency: '2.1s',
    note: '未配置 API Key',
  },
  {
    id: 'qwen3.5-32b',
    name: 'Qwen 3.5 32B',
    provider: '本地 · llama.cpp',
    context: 128000,
    priceIn: 0,
    priceOut: 0,
    enabled: false,
    latency: '—',
    note: '本机模型未启动',
  },
]

export const usageSeed: UsageDay[] = [
  { day: '10-15', input: 118000, output: 32000, cache: 46000, sessions: 7 },
  { day: '10-16', input: 96000, output: 27000, cache: 38000, sessions: 5 },
  { day: '10-17', input: 142000, output: 39000, cache: 58000, sessions: 8 },
  { day: '10-18', input: 86000, output: 24000, cache: 33000, sessions: 4 },
  { day: '10-19', input: 154000, output: 44000, cache: 64000, sessions: 9 },
  { day: '10-20', input: 128000, output: 36000, cache: 52000, sessions: 7 },
  { day: '10-21', input: 72000, output: 21000, cache: 28000, sessions: 4 },
  { day: '10-22', input: 166000, output: 46000, cache: 70000, sessions: 10 },
  { day: '10-23', input: 108000, output: 30000, cache: 44000, sessions: 6 },
  { day: '10-24', input: 92000, output: 26000, cache: 36000, sessions: 5 },
  { day: '10-25', input: 148000, output: 41000, cache: 61000, sessions: 8 },
  { day: '10-26', input: 134000, output: 37000, cache: 55000, sessions: 7 },
  { day: '10-27', input: 78000, output: 23000, cache: 31000, sessions: 4 },
  { day: '10-28', input: 172000, output: 48000, cache: 73000, sessions: 10 },
  { day: '10-29', input: 120000, output: 33000, cache: 49000, sessions: 6 },
  { day: '10-30', input: 158000, output: 43000, cache: 66000, sessions: 9 },
  { day: '10-31', input: 88000, output: 24000, cache: 32000, sessions: 6 },
  { day: '11-01', input: 62000, output: 18000, cache: 28000, sessions: 4 },
  { day: '11-02', input: 124000, output: 36000, cache: 52000, sessions: 8 },
  { day: '11-03', input: 156000, output: 44000, cache: 61000, sessions: 9 },
  { day: '11-04', input: 92000, output: 27000, cache: 37000, sessions: 5 },
  { day: '11-05', input: 74000, output: 21000, cache: 26000, sessions: 4 },
  { day: '11-06', input: 138000, output: 39000, cache: 58000, sessions: 7 },
  { day: '11-07', input: 168000, output: 48000, cache: 72000, sessions: 10 },
  { day: '11-08', input: 112000, output: 33000, cache: 48000, sessions: 6 },
  { day: '11-09', input: 96000, output: 28000, cache: 39000, sessions: 5 },
  { day: '11-10', input: 182000, output: 52000, cache: 84000, sessions: 11 },
  { day: '11-11', input: 208000, output: 61000, cache: 98000, sessions: 12 },
  { day: '11-12', input: 146000, output: 42000, cache: 66000, sessions: 8 },
  { day: '11-13', input: 174000, output: 50000, cache: 79000, sessions: 9 },
]

export const notificationSeed: Notification[] = [
  {
    id: 'n1',
    title: '等待批准',
    detail: '「修复流式输出在重连后重复」请求运行测试套件',
    ts: now - 3 * MIN,
    read: false,
    tone: 'warning',
    sessionId: 's2',
  },
  {
    id: 'n2',
    title: '后台任务完成',
    detail: 'api-scout 已生成 36 个 MCP 工具的风险矩阵',
    ts: now - 34 * MIN,
    read: false,
    tone: 'success',
    sessionId: 's3',
  },
  {
    id: 'n3',
    title: 'MCP 服务器连接失败',
    detail: 'playwright 缺少 chromium 可执行文件',
    ts: now - 2 * HOUR,
    read: true,
    tone: 'error',
  },
  {
    id: 'n4',
    title: '今日用量已更新',
    detail: '174k tokens · 约 $0.42 · 9 个会话',
    ts: now - 5 * HOUR,
    read: true,
    tone: 'info',
  },
]

const readmeContent = `# harness

独立 Agent Harness 的前端工作台。

## 开发

\`\`\`bash
cd clients/web
npm install
npm run dev
\`\`\`

前端不引用内核实现，通过事件流协议接收：

- 会话与消息
- 工具调用（开始 / 结果 / 错误）
- 审批请求与决议
- 计划更新
- 子智能体与后台任务
- 用量与上下文占用

## 结构

\`\`\`
src/
  components/   视图与运行卡片
  lib/          状态、事件、格式化
  styles/       设计令牌与布局
  types.ts      前端领域类型
\`\`\`

## 视觉

暖炭色底、琥珀状态色、等宽字体承载运行信息。信息密度参考 Codex 与 DSH，但不复制其导航结构。
`

const appContent = `import { Shell } from '../components/Shell'
import { ChatView } from './views/ChatView'
import { FilesView } from './views/FilesView'
import { TasksView } from './views/TasksView'
import { useUIStore } from '../shared/store'

export function App() {
  const view = useUIStore((s) => s.view)

  return (
    <Shell>
      {view === 'chat' && <ChatView />}
      {view === 'files' && <FilesView />}
      {view === 'tasks' && <TasksView />}
    </Shell>
  )
}
`

const composerContent = `import { ArrowUp, Paperclip, ShieldCheck } from 'lucide-react'
import { useComposer } from '../lib/store'

export function Composer() {
  const { draft, setDraft, submit, status } = useComposer()

  return (
    <div className="composer">
      <div className="composer-context" />
      <textarea
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={submit}
        placeholder="给 Harness 下达任务…"
        rows={3}
      />
      <div className="composer-bar">
        <button aria-label="附件"><Paperclip size={16} /></button>
        <button className="permission"><ShieldCheck size={15} /> 询问</button>
        <div className="spacer" />
        <span className="model">DeepSeek V4.1 Flash</span>
        <button className={status === 'running' ? 'stop' : 'send'}>
          <ArrowUp size={16} />
        </button>
      </div>
    </div>
  )
}
`

const eventsContent = `export type RunEvent =
  | { type: 'message.delta'; id: string; text: string }
  | { type: 'tool.start'; id: string; name: string; input: unknown }
  | { type: 'tool.result'; id: string; output: string }
  | { type: 'approval.request'; id: string; command: string }
  | { type: 'plan.update'; steps: PlanStep[] }
  | { type: 'run.end'; usage: Usage }

export function replaySince(seq: number) {
  return events.filter((event) => event.seq > seq)
}

export function cursorFor(session: Session) {
  return session.events.at(-1)?.seq ?? 0
}
`

const tokensContent = `:root {
  --bg-app: #0a0a0b;
  --bg-panel: #0f1012;
  --bg-elevated: #141518;
  --text: #edebe6;
  --text-2: #a7a49d;
  --text-3: #75726b;
  --line: rgba(255, 255, 255, 0.065);
  --accent: #e8a46b;
  --success: #86c29a;
  --danger: #e8756a;
  --info: #8fb2e8;
}

[data-theme='light'] {
  --bg-app: #f4f2ed;
  --bg-panel: #fbfaf7;
  --bg-elevated: #ffffff;
  --text: #1b1a18;
  --text-2: #5e5b55;
  --line: rgba(27, 26, 24, 0.09);
}
`

const architectureContent = `# 前端架构

界面由三层组成：工作区、执行流、运行观测。

## 事件模型

内核通过 NDJSON 事件流发送四类事件：

1. \`message.*\` — 文本增量与完成
2. \`tool.*\` — 工具开始、结果、错误
3. \`approval.*\` — 审批请求与决议
4. \`run.*\` — 运行生命周期与用量

前端不持久化自己的运行事实，只保留可回放的视图状态。

## 视图

- \`ChatView\` 承载执行流
- \`FilesView\` 承载工作区与 diff
- \`TasksView\` 承载子智能体、后台任务与自动化
- \`InsightsView\` 承载用量与成本
- \`ExtensionsView\` 承载 MCP、技能与钩子
`

const protocolContent = `# 运行协议（草案）

每个会话有一个单调递增的事件序号。断线重连时客户端发送最后收到的 \`seq\`，
服务端只补发之后的事件。

\`\`\`json
{ "seq": 41, "type": "tool.start", "tool": "edit", "path": "src/App.tsx" }
{ "seq": 42, "type": "tool.result", "tool": "edit", "ok": true }
{ "seq": 43, "type": "approval.request", "command": "npm test", "risk": "low" }
\`\`\`

审批请求必须带 \`id\`、\`risk\` 与可读的 \`reason\`。客户端拒绝时发送
\`{ "type": "approval.resolve", "id": "ap-1", "decision": "denied" }\`。
`

const testContent = `import { describe, it, expect } from 'node:test'
import { replaySince, cursorFor } from '../src/lib/events'

describe('stream replay', () => {
  it('replays only events after the cursor', () => {
    const first = replaySince(0)
    const second = replaySince(first.at(-1)!.seq)
    expect(second).toHaveLength(0)
  })

  it('keeps the cursor monotonic after reconnect', () => {
    const cursor = cursorFor(session)
    expect(replaySince(cursor)).toHaveLength(0)
  })
})
`

const configContent = `version: 1
project: harness
defaultModel: deepseek-v4.1-flash
effort: high
permission: ask

context:
  files:
    - AGENTS.md
    - docs/architecture.md
  compactAt: 0.72

ui:
  theme: dark
  accent: ember
  density: compact
`

const permissionsContent = `mcp:
  default: ask
  overrides:
    filesystem.read_file: allow
    filesystem.write_file: ask
    network.*: ask

bash:
  allow:
    - npm run check
    - npm test
    - git status
  ask:
    - "*"
  deny:
    - "rm -rf *"
    - "format *"
`

export const fileTreeSeed: FileNode[] = [
  {
    id: 'f-root',
    name: 'harness',
    path: '',
    type: 'dir',
    children: [
      { id: 'f-agents', name: 'AGENTS.md', path: 'AGENTS.md', type: 'file', content: '# Harness 开发边界\n\n这是独立 Agent Harness。内核、模型适配、工具、权限、会话与运行生命周期属于此仓库。DSH 仅作参考。\n\n## 推进方式\n\n开工先读 README 与仓库边界；本轮做哪一段由当前任务决定。\n\n- 完成的标准以本轮开工时写下的判据为准。\n- 新行为最多配一条测试。\n- 每个能跑的状态提交一次。', language: 'markdown' },
      { id: 'f-readme', name: 'README.md', path: 'README.md', type: 'file', content: readmeContent, language: 'markdown', modified: true },
      { id: 'f-pkg', name: 'package.json', path: 'package.json', type: 'file', content: '{\n  "name": "harness",\n  "version": "0.1.0",\n  "private": true,\n  "type": "module",\n  "scripts": {\n    "dev": "vite",\n    "check": "tsc --noEmit",\n    "test": "tsx --test tests/*.test.ts"\n  }\n}', language: 'json' },
      {
        id: 'f-src',
        name: 'src',
        path: 'src',
        type: 'dir',
        children: [
          { id: 'f-main', name: 'main.tsx', path: 'src/main.tsx', type: 'file', content: "import { createRoot } from 'react-dom/client'\nimport { App } from '../app/App'\nimport './styles/tokens.css'\nimport './styles/app.css'\n\ncreateRoot(document.getElementById('root')!).render(<App />)\n", language: 'tsx' },
          { id: 'f-app', name: 'App.tsx', path: 'src/App.tsx', type: 'file', content: appContent, language: 'tsx', modified: true },
          {
            id: 'f-components',
            name: 'components',
            path: 'src/components',
            type: 'dir',
            children: [
              { id: 'f-sidebar', name: 'SessionSidebar.tsx', path: 'src/components/SessionSidebar.tsx', type: 'file', content: "import { Plus, Search } from 'lucide-react'\nimport { useSessions } from '../lib/store'\n\nexport function SessionSidebar() {\n  const { groups, activeId, select } = useSessions()\n\n  return (\n    <aside className=\"sidebar\">\n      <button className=\"new-session\"><Plus size={15} /> 新建会话</button>\n      {groups.map((group) => (\n        <section key={group.label}>\n          <h2>{group.label}</h2>\n          {group.items.map((item) => (\n            <button key={item.id} onClick={() => select(item.id)} data-active={item.id === activeId}>\n              {item.title}\n            </button>\n          ))}\n        </section>\n      ))}\n    </aside>\n  )\n}\n", language: 'tsx' },
              { id: 'f-chat', name: 'ChatStream.tsx', path: 'src/components/ChatStream.tsx', type: 'file', content: "import { Markdown } from '../lib/markdown'\nimport { ToolCard } from './ToolCard'\nimport { ApprovalCard } from './ApprovalCard'\n\nexport function ChatStream({ items }: { items: ChatItem[] }) {\n  return (\n    <div className=\"stream\">\n      {items.map((item) => {\n        if (item.kind === 'tool') return <ToolCard key={item.id} tool={item.tool} />\n        if (item.kind === 'approval') return <ApprovalCard key={item.id} approval={item.approval} />\n        return <Markdown key={item.id} source={item.text} />\n      })}\n    </div>\n  )\n}\n", language: 'tsx', modified: true },
              { id: 'f-composer', name: 'Composer.tsx', path: 'src/components/Composer.tsx', type: 'file', content: composerContent, language: 'tsx', modified: true },
              { id: 'f-inspector', name: 'RunInspector.tsx', path: 'src/components/RunInspector.tsx', type: 'file', content: "import { useState } from 'react'\nimport { ActivityTab } from './inspector/ActivityTab'\nimport { ContextTab } from './inspector/ContextTab'\n\nexport function RunInspector() {\n  const [tab, setTab] = useState<'activity' | 'files' | 'changes' | 'context'>('activity')\n  return (\n    <aside className=\"inspector\">\n      <nav>{['activity', 'files', 'changes', 'context'].map((id) => (\n        <button key={id} data-active={tab === id} onClick={() => setTab(id as typeof tab)}>{id}</button>\n      ))}</nav>\n      {tab === 'activity' && <ActivityTab />}\n      {tab === 'context' && <ContextTab />}\n    </aside>\n  )\n}\n", language: 'tsx', added: true },
            ],
          },
          {
            id: 'f-lib',
            name: 'lib',
            path: 'src/lib',
            type: 'dir',
            children: [
              { id: 'f-events', name: 'events.ts', path: 'src/lib/events.ts', type: 'file', content: eventsContent, language: 'ts', modified: true },
              { id: 'f-store', name: 'store.ts', path: 'src/lib/store.ts', type: 'file', content: "import { create } from 'zustand'\nimport { persist } from 'zustand/middleware'\n\nexport const useUIStore = create<UIState>()(\n  persist(\n    (set, get) => ({\n      view: 'chat',\n      activeSessionId: 's1',\n      setView: (view) => set({ view }),\n      send: (text) => runTurn({ get, set }, text),\n    }),\n    { name: 'harness-ui' },\n  ),\n)\n", language: 'ts' },
              { id: 'f-format', name: 'format.ts', path: 'src/lib/format.ts', type: 'file', content: "export function relativeTime(ts: number) {\n  const diff = Date.now() - ts\n  const minutes = Math.floor(diff / 60_000)\n  if (minutes < 1) return '刚刚'\n  if (minutes < 60) return minutes + ' 分钟'\n  const hours = Math.floor(minutes / 60)\n  if (hours < 24) return hours + ' 小时'\n  return Math.floor(hours / 24) + ' 天'\n}\n\nexport function compactNumber(value: number) {\n  if (value >= 1_000_000) return (value / 1_000_000).toFixed(2) + 'M'\n  if (value >= 1000) return (value / 1000).toFixed(1) + 'k'\n  return String(value)\n}\n", language: 'ts' },
            ],
          },
          {
            id: 'f-styles',
            name: 'styles',
            path: 'src/styles',
            type: 'dir',
            children: [
              { id: 'f-tokens', name: 'tokens.css', path: 'src/styles/tokens.css', type: 'file', content: tokensContent, language: 'css', modified: true },
              { id: 'f-appcss', name: 'app.css', path: 'src/styles/app.css', type: 'file', content: ".app {\n  display: grid;\n  grid-template-columns: 58px 284px minmax(0, 1fr) 348px;\n  height: 100dvh;\n  background: var(--bg-app);\n  color: var(--text);\n}\n\n@media (max-width: 1200px) {\n  .app { grid-template-columns: 58px 264px minmax(0, 1fr); }\n  .inspector { display: none; }\n}\n", language: 'css' },
            ],
          },
        ],
      },
      {
        id: 'f-docs',
        name: 'docs',
        path: 'docs',
        type: 'dir',
        children: [
          { id: 'f-arch', name: 'architecture.md', path: 'docs/architecture.md', type: 'file', content: architectureContent, language: 'markdown' },
          { id: 'f-proto', name: 'protocol.md', path: 'docs/protocol.md', type: 'file', content: protocolContent, language: 'markdown' },
        ],
      },
      {
        id: 'f-tests',
        name: 'tests',
        path: 'tests',
        type: 'dir',
        children: [
          { id: 'f-streamtest', name: 'stream.test.ts', path: 'tests/stream.test.ts', type: 'file', content: testContent, language: 'ts', modified: true },
        ],
      },
      {
        id: 'f-artifacts',
        name: 'artifacts',
        path: 'artifacts',
        type: 'dir',
        children: [
          { id: 'f-flow', name: 'session-flow.html', path: 'artifacts/session-flow.html', type: 'file', content: '<!doctype html>\n<html>\n  <body>\n    <main class="preview">\n      <h1>Session flow</h1>\n      <p>Tool card / approval card / plan progress</p>\n    </main>\n  </body>\n</html>\n', language: 'html', added: true },
        ],
      },
      {
        id: 'f-dot',
        name: '.harness',
        path: '.harness',
        type: 'dir',
        children: [
          { id: 'f-config', name: 'config.yml', path: '.harness/config.yml', type: 'file', content: configContent, language: 'yaml' },
          { id: 'f-perms', name: 'permissions.yml', path: '.harness/permissions.yml', type: 'file', content: permissionsContent, language: 'yaml', modified: true },
        ],
      },
    ],
  },
]

export const terminalSeed: TerminalLine[] = [
  { id: 'tl1', kind: 'meta', text: 'Harness Terminal · G:\\work\\harness' },
  { id: 'tl2', kind: 'input', text: 'git status --short' },
  { id: 'tl3', kind: 'output', text: ' M README.md\n M src/App.tsx\n M src/components/ChatStream.tsx\n M src/components/Composer.tsx\n M src/lib/events.ts\n M src/styles/tokens.css\n M tests/stream.test.ts\n?? src/components/RunInspector.tsx' },
  { id: 'tl4', kind: 'input', text: 'npm run check' },
  { id: 'tl5', kind: 'output', text: '> harness-web@0.1.0 check\n> tsc --noEmit\n' },
  { id: 'tl6', kind: 'success', text: '✓ 0 errors · 1.24s' },
]

export const suggestions = [
  {
    id: 'sug1',
    title: '补一个审批策略',
    detail: '让 MCP 写入在工作区外必须二次确认',
    prompt: '给 MCP 工具补一个审批策略：工作区外的写入必须二次确认，并补一条测试。',
    icon: 'shield',
  },
  {
    id: 'sug2',
    title: '检查窄屏布局',
    detail: '在 768px 下验证会话流与输入框',
    prompt: '检查 768px 下的会话流布局，修掉输入框和工具卡片的溢出。',
    icon: 'layout',
  },
  {
    id: 'sug3',
    title: '总结今天的改动',
    detail: '按文件与风险等级生成摘要',
    prompt: '总结今天的所有改动，按文件和风险等级分组，写进日报。',
    icon: 'summary',
  },
  {
    id: 'sug4',
    title: '接入一个新的 MCP 服务器',
    detail: '从命令安装并列出可用工具',
    prompt: '接入 playwright MCP 服务器，列出可用工具并验证截图能力。',
    icon: 'plug',
  },
]
