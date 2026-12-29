/**
 * Studio 的命令清单：⌘K 命令中心与输入框的 `/` 菜单共用的唯一来源。
 *
 * 这里只有界面动作与表面入口；会话列表是数据，由命令中心自己从 store 取。
 * 每条命令只描述「做什么」，关掉浮层属于调用方：命令中心关它自己的浮层，
 * 输入框清自己的草稿——两种入口的收尾不一样，混进 run 里就必然有一边做错。
 */

import { useMemo } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import { useSurfaces } from './surfaces'
import { useStudioAppearance } from './appearance'
import type { IconName } from '../ui/icons'

/** 一条可执行命令。 */
export interface StudioCommand {
  /** 稳定键。 */
  readonly key: string
  /** 分组标题。 */
  readonly group: string
  /** 主标签。 */
  readonly label: string
  /** 右侧提示（模式、时间、快捷键）。 */
  readonly hint?: string
  /** 图标。 */
  readonly icon: IconName
  /** 参与匹配的额外文本。 */
  readonly keywords?: string
  /**
   * 执行后是否由另一个表面接管浮层。
   *
   * 打开面板/纸页的命令会把命令中心整个换掉，调用方不能再先关一次：关掉之后
   * 浮层栈里的当前项已经被替换，再把旧的关一遍会把刚打开的那个撤回去。
   */
  readonly opensSurface?: boolean
  /** 执行。 */
  readonly run: () => void
}

/**
 * 当前可用的命令：操作与表面入口，按 store、外观与已注册表面现算。
 *
 * 会话与运行状态每次渲染重读：停止只在真的有一轮在跑时出现，外观标签跟着当前
 * 主题变。表面注册表变化（插件热替换）后入口立即跟随。
 * @returns 命令清单，顺序即默认展示顺序。
 */
export function useStudioCommands(): readonly StudioCommand[] {
  const surfaces = useSurfaces()
  const sessions = useUIStore((state) => state.sessions)
  const activeSessionId = useUIStore((state) => state.activeSessionId)
  const appearance = useStudioAppearance()

  return useMemo<readonly StudioCommand[]>(() => {
    const store = useUIStore.getState()
    const list: StudioCommand[] = []

    list.push({
      key: 'action:new',
      group: '操作',
      label: '新建会话',
      hint: '空白对话',
      icon: 'plus',
      keywords: 'new session 新会话 创建',
      run: () => {
        store.createSession()
        window.dispatchEvent(new CustomEvent('studio:focus-composer'))
      },
    })

    list.push({
      key: 'action:theme',
      group: '操作',
      label: appearance.theme === 'dark' ? '切换到纸白外观' : '切换到暗色外观',
      hint: appearance.theme === 'dark' ? 'Paper' : 'Dark',
      icon: appearance.theme === 'dark' ? 'sun' : 'moon',
      keywords: 'theme appearance 主题 外观 颜色 纸白 暗色',
      run: () => {
        appearance.setTheme(appearance.theme === 'dark' ? 'light' : 'dark')
      },
    })

    list.push({
      key: 'action:motion',
      group: '操作',
      label: appearance.motion ? '减少动态效果' : '恢复动态效果',
      hint: appearance.motion ? '开' : '关',
      icon: 'bolt',
      keywords: 'motion animation 动效 动态',
      run: () => {
        appearance.toggleMotion()
      },
    })

    list.push({
      key: 'action:mode-info',
      group: '操作',
      label: '查看当前方式',
      hint: '⌘I',
      icon: 'info',
      keywords: 'mode 模式 方式 当前 运行 inspect',
      opensSurface: true,
      run: () => {
        surfaces.open('mode-info')
      },
    })

    list.push({
      key: 'action:settings',
      group: '操作',
      label: '设置',
      hint: '外观与宿主信息',
      icon: 'settings',
      keywords: 'settings preferences 设置 偏好',
      opensSurface: true,
      run: () => {
        surfaces.open('settings')
      },
    })

    list.push({
      key: 'action:clear-sessions',
      group: '操作',
      label: '清空全部会话',
      hint: '需要确认',
      icon: 'trash',
      keywords: 'clear delete remove 清空 删除 全部 会话',
      run: () => {
        // 破坏性动作只发确认请求：输入区出确认条，确认后才真的删。
        window.dispatchEvent(new CustomEvent('studio:clear-sessions'))
      },
    })

    const current = sessions.find((session) => session.id === activeSessionId)
    if (current?.status === 'running') {
      list.push({
        key: 'action:stop',
        group: '操作',
        label: '停止当前运行',
        hint: 'Esc Esc',
        icon: 'stop',
        keywords: 'stop cancel 停止 取消',
        run: () => {
          store.stopRun(current.id)
        },
      })
    }

    for (const def of surfaces.defs) {
      if (def.id === 'command-center' || def.hidden === true) continue
      list.push({
        key: `surface:${def.id}`,
        group: '打开',
        label: def.title,
        hint: def.group,
        icon: def.icon ?? 'expand',
        keywords: `surface open 打开 ${def.id} ${(def.keywords ?? []).join(' ')}`,
        // 面板加入 dock，不替换命令浮层；需要先关命令中心。
        opensSurface: def.kind !== 'panel',
        run: () => {
          surfaces.open(def.id)
        },
      })
    }

    return list
  }, [sessions, activeSessionId, appearance, surfaces])
}

/**
 * 按关键词过滤命令：标签、提示、关键词与分组都参与匹配。
 *
 * 标签以关键词开头的排在前面——输入 `停` 时「停止当前运行」不该排在任何一条
 * 只是关键词里带「停」的命令后面。
 * @param commands - 待过滤的命令。
 * @param query - 用户已经输入的部分，可带前导 `/`。
 * @returns 过滤后的命令；空查询原样返回。
 */
export function filterCommands(
  commands: readonly StudioCommand[],
  query: string,
): readonly StudioCommand[] {
  const needle = query.trim().replace(/^\//, '').toLowerCase()
  if (needle === '') return commands
  return commands
    .filter((command) => {
      const haystack = `${command.label} ${command.hint ?? ''} ${command.keywords ?? ''} ${command.group}`
      return haystack.toLowerCase().includes(needle)
    })
    .sort((left, right) => {
      const leftStarts = left.label.toLowerCase().startsWith(needle) ? 0 : 1
      const rightStarts = right.label.toLowerCase().startsWith(needle) ? 0 : 1
      return leftStarts - rightStarts
    })
}
