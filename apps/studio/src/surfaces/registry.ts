import { commandCenterDef } from '../runtime/command-center'
import { clearSessionsDef } from '../runtime/clear-sessions'
import { contentSurfaceDefs } from './content'
import type { SurfaceDef } from '../runtime/surfaces'

/** 全部内置表面 + 内容表面；命令中心永远在，清空会话只由代码/路由打开。 */
export const surfaceDefs: readonly SurfaceDef[] = [
  commandCenterDef,
  clearSessionsDef,
  ...contentSurfaceDefs,
]
