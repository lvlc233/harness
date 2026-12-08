/**
 * release：内容寻址的 world 存储与壳候选监督器。
 *
 * 一个 release 的身份是「整壳 + schema + 捆绑的第一方能力」的内容哈希，settings
 * 不在里面。切换世界是先校验、再落地内容、需要时快照旧数据、最后一次原子替换
 * 指针；失败不切，回滚带数据，schema 变了就必须有数据快照。
 *
 * @module @new-harness/release
 */

export * from './error.ts'
export * from './identity.ts'
export * from './data.ts'
export * from './store.ts'
export * from './supervisor.ts'
