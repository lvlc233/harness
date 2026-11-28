import { manifest as chat } from '@new-harness/client-ui-chat'
import { manifest as extensions } from '@new-harness/client-ui-extensions'
import { manifest as files } from '@new-harness/client-ui-files'
import { manifest as insights } from '@new-harness/client-ui-insights'
import { manifest as inspector } from '@new-harness/client-ui-inspector'
import { manifest as palette } from '@new-harness/client-ui-palette'
import { manifest as settings } from '@new-harness/client-ui-settings'
import { manifest as tasks } from '@new-harness/client-ui-tasks'
import { manifest as terminal } from '@new-harness/client-ui-terminal'
import type { UiRow } from './rows'

/**
 * 默认行：全部由各 `@new-harness/client-ui-*` 包的 manifest 收集而来。
 *
 * 主区域的顺序就是 `ViewId` 的声明顺序；浮层与面板各一行。
 */
export const DEFAULT_ROWS: readonly UiRow[] = [
  chat,
  files,
  tasks,
  insights,
  extensions,
  settings,
  terminal,
  palette,
  inspector,
]
