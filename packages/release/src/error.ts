/**
 * release 操作的拒绝与失败分类。
 *
 * 一个错误类型贯穿存储、数据面入口与壳候选监督器：调用方只看 `code` 决定显示
 * 什么、要不要重试，不解析错误文本。
 *
 * @module @new-harness/release/error
 */

/** release 操作的拒绝与失败分类。 */
export type ReleaseErrorCode =
  | 'invalid-request'
  | 'store-corrupt'
  | 'requires-user'
  | 'world-not-bootstrapped'
  | 'world-already-bootstrapped'
  | 'content-unhealthy'
  | 'unknown-stage'
  | 'stage-unhealthy'
  | 'stage-content-changed'
  | 'unknown-release'
  | 'release-content-corrupt'
  | 'install-failed'
  | 'schema-change-requires-data-plane'
  | 'snapshot-failed'
  | 'snapshot-schema-mismatch'
  | 'rollback-target-missing'
  | 'rollback-requires-data-plane'
  | 'rollback-snapshot-missing'
  | 'rollback-snapshot-schema-mismatch'
  | 'rollback-restore-failed'
  | 'unknown-candidate'
  | 'candidate-unhealthy'
  | 'candidate-not-opening'
  | 'candidate-not-live'
  | 'candidate-settled'
  | 'keep-requires-user'
  | 'medium-unsupported'
  | 'shell-already-attached'
  | 'shell-not-attached'

/** 本包的拒绝；调用方只看 code 决定怎么显示。 */
export class ReleaseError extends Error {
  /** 拒绝分类。 */
  readonly code: ReleaseErrorCode

  /**
   * @param code - 拒绝分类。
   * @param message - 给人读的说明。
   */
  constructor(code: ReleaseErrorCode, message: string) {
    super(message)
    this.name = 'ReleaseError'
    this.code = code
  }
}
