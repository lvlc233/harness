import type { ChatToolItem, ToolRun } from '@new-harness/client-ui-core/types'
import type { IconName } from '../ui/icons'

/**
 * 一次工具调用在“文件动作”上的归类：读取、写入、编辑，或都不是。
 *
 * 归约器的种类表只认 `read`/`write`/`edit` 这类短名，宿主工具的 `read_file` 会落
 * 到 `mcp`；这里先按工具原名判断，再按种类回退，只影响图标、展示名与“能否打开
 * 文件面”，不改变结果。
 * @param item - 对话里的工具卡。
 * @returns 文件动作类别。
 */
function fileActionOf(item: ChatToolItem): 'read' | 'write' | 'edit' | 'other' {
  const label = item.tool.label.toLowerCase()
  if (/^(read|cat|view|open)/.test(label)) return 'read'
  if (/^(write|create|save)/.test(label)) return 'write'
  if (/^(edit|apply_patch|patch|replace|insert)/.test(label)) return 'edit'
  switch (item.tool.kind) {
    case 'read':
      return 'read'
    case 'write':
      return 'write'
    case 'edit':
      return 'edit'
    default:
      return 'other'
  }
}

/**
 * 工具种类到图标：同一套几何语言里只按“这个工具在做什么”选最接近的一个。
 *
 * 归约器只认识固定的名字表，宿主插件提供的工具会落到 `mcp`；这里先按工具原名
 * 的前缀给一个更贴切的图标，认不出来才按种类回退。图标只表达形状，不改变任
 * 何状态文字。
 * @param item - 对话里的工具卡。
 * @returns 图标名。
 */
export function toolIconOf(item: ChatToolItem): IconName {
  const label = item.tool.label.toLowerCase()
  if (fileActionOf(item) !== 'other') return 'file'
  if (/^(ls|list_dir|list_files|find_files|glob)/.test(label)) return 'folder'
  if (/^(grep|search|query)/.test(label)) return 'search'
  if (/^(shell|run_command|terminal|exec|start_job|job)/.test(label)) return 'terminal'
  if (/^(web|browser|fetch|http)/.test(label)) return 'external'
  if (/^git/.test(label)) return 'branch'

  switch (item.tool.kind) {
    case 'read':
    case 'edit':
    case 'write':
    case 'artifact':
      return 'file'
    case 'grep':
    case 'glob':
      return 'search'
    case 'bash':
      return 'terminal'
    case 'web':
      return 'external'
    case 'subagent':
      return 'subagents'
    case 'todo':
    case 'plan':
      return 'plan'
    case 'think':
      return 'info'
    case 'mcp':
      return 'tool'
    default:
      return 'tool'
  }
}

/**
 * 工具名到人类可读的动作名。
 *
 * 只按工具原名归类，不改写任何结果；认不出来的工具原样显示后端名字，不猜。
 * @param item - 对话里的工具卡。
 * @returns 展示名；认不出来时就是工具原名。
 */
export function toolDisplayNameOf(item: ChatToolItem): string {
  const label = item.tool.label.toLowerCase()
  const action = fileActionOf(item)
  if (action === 'read') return '读取文件'
  if (action === 'write') return '写入文件'
  if (action === 'edit') return '编辑文件'
  if (/^(ls|list_dir|list_files|tree)/.test(label)) return '浏览目录'
  if (/^(find_files|glob)/.test(label)) return '查找文件'
  if (/^(grep|search|query)/.test(label)) return '搜索'
  if (/^(run_command|shell|terminal|exec|run)/.test(label)) return '运行命令'
  if (/^git/.test(label)) return 'Git'
  if (/^(web|browser|fetch|http)/.test(label)) return '联网'
  if (/^(delegate|subagent|team)/.test(label)) return '子代理'
  if (/^(todo|plan|update_plan|get_plan)/.test(label)) return '待办'
  if (/^(job|start_job|list_jobs|kill_job)/.test(label)) return '后台任务'
  return item.tool.label
}

/** 在工具参数里按这些键找“这次调用指着什么”。 */
const TARGET_KEYS = [
  'path',
  'file_path',
  'filePath',
  'file',
  'command',
  'cmd',
  'pattern',
  'query',
  'url',
  'description',
  'prompt',
] as const

/** 可以被 `read`/`edit` 等工具打开到文件表面的参数键。 */
const PATH_KEYS = ['path', 'file_path', 'filePath', 'file'] as const

/**
 * 把工具参数解析成对象；参数不是 JSON 时返回 undefined，不猜结构。
 * @param input - 工具发起事件里的原始参数字符串。
 * @returns 解析出的对象；不是 JSON 对象时为 undefined。
 */
function parseInput(input: string | undefined): Record<string, unknown> | undefined {
  if (input === undefined || input.trim() === '') return undefined
  try {
    const value: unknown = JSON.parse(input)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    return value as Record<string, unknown>
  } catch {
    return undefined
  }
}

/**
 * 取工具参数里一个可读的单行摘要（路径、命令、模式或查询）。
 *
 * 只读参数里的既有文本，不推断工具做了什么；参数不是 JSON 时退回参数原文的
 * 第一行。
 * @param tool - 一次工具调用。
 * @returns 摘要文本；没有可用参数时为 undefined。
 */
export function toolSummaryOf(tool: ToolRun): string | undefined {
  const parsed = parseInput(tool.input)
  if (parsed !== undefined) {
    for (const key of TARGET_KEYS) {
      const value = parsed[key]
      if (typeof value === 'string' && value.trim() !== '') return oneLine(value)
    }
    for (const value of Object.values(parsed)) {
      if (typeof value === 'string' && value.trim() !== '') return oneLine(value)
    }
    return undefined
  }
  if (tool.input === undefined) return undefined
  return oneLine(tool.input)
}

/**
 * 取工具调用指向的工作区路径；只有参数里明确带路径键时才有。
 * @param tool - 一次工具调用。
 * @returns 工作区相对路径；不是文件类调用时为 undefined。
 */
function toolPathOf(tool: ToolRun): string | undefined {
  const parsed = parseInput(tool.input)
  if (parsed === undefined) return undefined
  for (const key of PATH_KEYS) {
    const value = parsed[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

/**
 * 把多行文本压成一行，供活动行使用。
 * @param value - 原始文本。
 * @returns 去掉换行的单行文本。
 */
function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/**
 * 活动行右侧的状态文案；`done` 不显示文字，只留状态点。
 * @param status - 工具状态。
 * @returns 状态文案；完成时为空串。
 */
export function toolStatusText(status: ToolRun['status']): string {
  switch (status) {
    case 'running':
      return '运行中'
    case 'error':
      return '失败'
    case 'stopped':
      return '已停止'
    case 'waiting':
      return '等待'
    case 'done':
      return ''
    default:
      return ''
  }
}

/**
 * 毫秒耗时转人类可读的短文本。
 * @param ms - 毫秒数。
 * @returns `820ms` / `3.4s` / `1m 12s`。
 */
function durationText(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`
}

/**
 * 运行中计时显示的文本：秒级滚动，超过一分钟显示分秒。
 * @param ms - 已运行毫秒数。
 * @returns `12s` / `1:07`。
 */
export function elapsedText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total}s`
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/**
 * 工具活动行的耗时：完成的调用算到结束时间，运行中的调用返回 undefined。
 * @param tool - 一次工具调用。
 * @returns 耗时文本；没有结束时间或耗时为 0 时省略。
 */
export function toolDurationOf(tool: ToolRun): string | undefined {
  if (tool.endedAt === undefined) return undefined
  const ms = tool.endedAt - tool.startedAt
  if (ms <= 0) return undefined
  return durationText(ms)
}

/**
 * 工具调用是否属于“结果指着一个文件”，可以召唤文件表面。
 * @param item - 对话里的工具卡。
 * @returns 可打开的工作区路径；不适用时 undefined。
 */
export function openablePathOf(item: ChatToolItem): string | undefined {
  if (fileActionOf(item) === 'other') return undefined
  return toolPathOf(item.tool)
}
