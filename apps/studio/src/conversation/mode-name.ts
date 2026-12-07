/**
 * 内置模式的展示名。
 *
 * 只在“当前方式”卡里用；对话区不显示模式名。契约 id 是给设置/扩展里的模式编辑
 * 用的，卡片上显示人能读的名字。自定义模式没有固定写法，把 kebab-case id 排成
 * 人话（debate → Debate），不猜意义、不改写契约 id。
 */
const MODE_NAMES: Record<string, string> = {
  chat: '对话',
  react: '边做边用工具',
  'plan-execute': '先计划后执行',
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
