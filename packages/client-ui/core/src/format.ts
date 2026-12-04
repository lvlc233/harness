import type { FileNode } from './types'

export const uid = (prefix = 'id') => `${prefix}-${Math.random().toString(36).slice(2, 9)}`

export function cn(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(' ')
}

export function relativeTime(ts: number, now = Date.now()) {
  const diff = Math.max(0, now - ts)
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diff < 45_000) return '刚刚'
  if (diff < hour) return `${Math.floor(diff / minute)} 分钟`
  if (diff < 6 * hour) return `${Math.floor(diff / hour)} 小时`
  const date = new Date(ts)
  const today = new Date(now)
  const yesterday = new Date(now - day)
  const pad = (n: number) => String(n).padStart(2, '0')
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  if (date.toDateString() === today.toDateString()) return clock
  if (date.toDateString() === yesterday.toDateString()) return `昨天 ${clock}`
  if (diff < 7 * day) return `${Math.floor(diff / day)} 天`
  return `${date.getMonth() + 1}月${date.getDate()}日`
}

export function clockTime(ts: number) {
  const date = new Date(ts)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export function fullTime(ts: number) {
  const date = new Date(ts)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${clockTime(ts)}`
}

export function compactNumber(value: number, digits = 1) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(digits)}M`
  if (value >= 1000) return `${(value / 1000).toFixed(digits)}k`
  return String(Math.round(value))
}

export function formatTokens(value: number) {
  return value.toLocaleString('en-US')
}

export function formatDuration(seconds: number) {
  if (seconds < 60) return `${Math.round(seconds)}s`
  const minutes = Math.floor(seconds / 60)
  const rest = Math.round(seconds % 60)
  if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

export function formatDurationMs(ms: number) {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return formatDuration(ms / 1000)
}

export function money(value: number) {
  if (value === 0) return '$0'
  if (value < 0.01) return `$${value.toFixed(4)}`
  if (value < 1) return `$${value.toFixed(3)}`
  return `$${value.toFixed(2)}`
}

export function basename(path: string) {
  const normalized = path.replace(/\\/g, '/')
  const parts = normalized.split('/')
  return parts[parts.length - 1] || path
}

export function dirname(path: string) {
  const normalized = path.replace(/\\/g, '/')
  const parts = normalized.split('/')
  parts.pop()
  return parts.join('/')
}

export function extname(path: string) {
  const name = basename(path)
  const index = name.lastIndexOf('.')
  return index === -1 ? '' : name.slice(index + 1).toLowerCase()
}

export function languageLabel(path: string) {
  const ext = extname(path)
  const map: Record<string, string> = {
    ts: 'TypeScript',
    tsx: 'TSX',
    js: 'JavaScript',
    jsx: 'JSX',
    css: 'CSS',
    html: 'HTML',
    md: 'Markdown',
    json: 'JSON',
    yml: 'YAML',
    yaml: 'YAML',
    py: 'Python',
    rs: 'Rust',
    go: 'Go',
    sql: 'SQL',
  }
  return map[ext] ?? ext.toUpperCase() ?? 'Text'
}

export function fileLanguage(path: string) {
  const ext = extname(path)
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'tsx',
    js: 'javascript',
    jsx: 'jsx',
    css: 'css',
    html: 'xml',
    md: 'markdown',
    json: 'json',
    yml: 'yaml',
    yaml: 'yaml',
    py: 'python',
    rs: 'rust',
    go: 'go',
    sql: 'sql',
  }
  return map[ext] ?? 'plaintext'
}

export function flattenFiles(nodes: FileNode[]): FileNode[] {
  const out: FileNode[] = []
  const walk = (list: FileNode[]) => {
    for (const node of list) {
      out.push(node)
      if (node.children) walk(node.children)
    }
  }
  walk(nodes)
  return out
}

export function findFile(nodes: FileNode[], path: string): FileNode | undefined {
  return flattenFiles(nodes).find((node) => node.path === path)
}

export function totalDiff(changes: Array<{ additions: number; deletions: number }>) {
  return changes.reduce(
    (acc, change) => ({ additions: acc.additions + change.additions, deletions: acc.deletions + change.deletions }),
    { additions: 0, deletions: 0 },
  )
}

export function statusLabel(status: string) {
  const map: Record<string, string> = {
    idle: '空闲',
    running: '运行中',
    waiting: '等待批准',
    error: '出错',
    done: '已完成',
    failed: '失败',
    queued: '排队中',
    connected: '已连接',
    disabled: '已停用',
    connecting: '连接中',
    pending: '待处理',
    approved: '已允许',
    denied: '已拒绝',
    always: '始终允许',
    active: '进行中',
    stopping: '停止中',
    completed: '已完成',
    killed: '已停止',
    unknown: '状态未知',
  }
  return map[status] ?? status
}

export function fileIconKind(path: string) {
  const ext = extname(path)
  if (['ts', 'tsx'].includes(ext)) return 'ts'
  if (['js', 'jsx'].includes(ext)) return 'js'
  if (ext === 'css') return 'css'
  if (ext === 'md') return 'md'
  if (['json', 'yml', 'yaml'].includes(ext)) return 'config'
  if (ext === 'html') return 'html'
  return 'file'
}

export function downloadText(filename: string, text: string, type = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}
