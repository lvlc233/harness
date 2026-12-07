import type { SurfaceDef } from '../../runtime/surfaces'
import { SessionsSurface } from './sessions'
import { FilesSurface } from './files'
import { TasksSurface } from './tasks'
import { UsageSurface } from './usage'
import { TraceSurface } from './trace'
import { ExtensionsSurface } from './extensions'
import { SubagentsSurface } from './subagents'
import { SettingsSurface } from './settings'

/**
 * 内容表面：命令中心之外、用户按需召唤的界面。
 *
 * 每个表面只接宿主真实存在的端点；id 是稳定契约，命令中心与快捷键按 id 打开。
 */
export const contentSurfaceDefs: readonly SurfaceDef[] = [
  {
    id: 'sessions',
    title: '会话',
    kind: 'sheet',
    group: '会话',
    icon: 'sessions',
    keywords: ['会话', '历史', 'session', 'sessions', '搜索', '分叉', 'fork', '新建'],
    component: SessionsSurface,
  },
  {
    id: 'files',
    title: '文件',
    kind: 'panel',
    group: '查看',
    icon: 'files',
    keywords: ['文件', '目录', '代码', 'file', 'files', 'tree', '工作区'],
    component: FilesSurface,
  },
  {
    id: 'tasks',
    title: '任务与作业',
    kind: 'panel',
    group: '查看',
    icon: 'tasks',
    keywords: ['任务', '作业', '后台', 'task', 'tasks', 'jobs', 'kill', '输出'],
    requires: 'tools',
    component: TasksSurface,
  },
  {
    id: 'usage',
    title: '用量',
    kind: 'panel',
    group: '查看',
    icon: 'usage',
    keywords: ['用量', 'token', '成本', '预算', 'usage', 'budget', 'context', '上下文'],
    component: UsageSurface,
  },
  {
    id: 'trace',
    title: '轨迹',
    kind: 'panel',
    group: '查看',
    icon: 'trace',
    keywords: ['轨迹', '耗时', 'span', 'trace', 'turn', 'step', 'tool'],
    component: TraceSurface,
  },
  {
    id: 'subagents',
    title: '子代理',
    kind: 'panel',
    group: '查看',
    icon: 'subagents',
    keywords: ['子代理', 'subagent', 'subagents', 'delegate', '树'],
    requires: 'tools',
    component: SubagentsSurface,
  },
  {
    id: 'extensions',
    title: '扩展',
    kind: 'sheet',
    group: '系统',
    icon: 'extensions',
    keywords: ['扩展', '插件', '模式', 'plugin', 'plugins', 'mode', 'modes', '安装', '校验'],
    component: ExtensionsSurface,
  },
  {
    id: 'settings',
    title: '设置',
    kind: 'sheet',
    group: '系统',
    icon: 'settings',
    keywords: ['设置', '外观', '主题', '模型', '宿主', 'settings', 'preferences', 'model'],
    component: SettingsSurface,
  },
]
