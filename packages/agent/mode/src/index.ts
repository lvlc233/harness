/**
 * `@new-harness/mode`：Agent 模式 = Agent 运行时的能力组织契约。
 *
 * 模式只声明能力类型、能力组织方式与默认策略；能力实现、具体模型/工具与
 * 拓扑投影都不在这里。模式从内置集合或 `<home>/modes/<id>.md` 解析，loop 按
 * 组织方式执行，装配层按能力声明选择工具面。
 *
 * @module @new-harness/mode
 */

export * from './types.ts'
export * from './builtins.ts'
export {
  assertOrganizationCapabilities,
  normalizeMode,
  requiredCapabilitiesOf,
} from './validate.ts'
export type { NormalizeModeOptions } from './validate.ts'
export { formatMode, parseMode } from './frontmatter.ts'
export {
  MODE_DIR,
  defaultMode,
  loadMode,
  loadModes,
  modeFile,
  parseModeText,
  readModeFile,
  writeMode,
} from './store.ts'
