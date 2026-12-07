import { commandCenterDef } from '../runtime/command-center'
import { contentSurfaceDefs } from './content'
import type { SurfaceDef } from '../runtime/surfaces'

/** 全部内置表面 + 内容表面；命令中心永远在。 */
export const surfaceDefs: readonly SurfaceDef[] = [
  commandCenterDef,
  ...contentSurfaceDefs,
]
