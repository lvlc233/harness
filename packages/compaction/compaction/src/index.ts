/**
 * 生成式历史压缩：按 token 预算触发，先修剪超阈值 tool 结果，再把旧跨度压成
 * 一条检查点消息；手动入口只在 record 空闲时执行。
 *
 * 事件声明（`compaction/prune`、`compaction/checkpoint`、`compaction/failed`）
 * 跟着实现走；历史折叠与消息渲染由装配层注入 record/loop 的单一实现。
 *
 * @module @new-harness/compaction
 */

export * from './types.ts'
export * from './config.ts'
export * from './capacity.ts'
export * from './checkpoint.ts'
export * from './prune.ts'
export * from './selection.ts'
export * from './summary.ts'
export * from './events.ts'
export { Compaction } from './service.ts'
export { Compaction as default } from './service.ts'
