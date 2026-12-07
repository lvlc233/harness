/**
 * 内置模式的展示名。
 *
 * 契约 id 是给设置/扩展里的模式编辑用的；对话与输入区只显示人能读的名字。自
 * 定义模式没有固定写法，把 kebab-case id 排成人话（debate → Debate），不猜意
 * 义、不改写契约 id。
 */
const MODE_NAMES: Record<string, string> = {
  chat: 'Chat',
  react: 'ReAct',
  'plan-execute': 'Plan · Execute',
}

/**
 * 把模式 id 读成展示名。
 * @param id - 模式契约 id；空串或 undefined 表示“还没有选”。
 * @returns 展示名。
 */
export function modeDisplayName(id: string | undefined): string {
  if (id === undefined || id === '') return '默认模式'
  const known = MODE_NAMES[id]
  if (known !== undefined) return known
  return id
    .split(/[-_.\s]+/)
    .filter((part) => part !== '')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}
