/**
 * capability host 的错误分类：拒绝原因用稳定 code 暴露，调用方（壳/客户端）
 * 只按 code 决定显示与重试，不解析文案。
 *
 * @module @new-harness/capability-runtime/errors
 */

/** host 拒绝请求时的错误分类。 */
export type HostErrorCode =
  | 'unknown-capability'
  | 'invalid-request'
  | 'preview-exists'
  | 'unknown-activation'
  | 'record-not-found'
  | 'keep-not-preview'
  | 'keep-requires-user'
  | 'keep-requires-explicit-consent'
  | 'cancel-not-preview'
  | 'holder-already-attached'
  | 'holder-not-attached'
  | 'activation-inactive'
  | 'activation-scope-mismatch'
  | 'activation-capability-mismatch'
  | 'state-conflict'
  | 'host-closed'
  | 'daemon-unavailable'
  | 'gesture-required'
  | 'gesture-invalid'
  | 'gesture-expired'
  | 'gesture-kind-mismatch'
  | 'gesture-record-mismatch'
  | 'gesture-activation-mismatch'
  | 'gesture-action-mismatch'
  | 'gesture-args-mismatch'
  | 'gesture-confirmation-mismatch'

/** host 的明确拒绝；调用方只看 code 决定怎么显示。 */
export class CapabilityHostError extends Error {
  /** 错误分类。 */
  readonly code: HostErrorCode

  /**
   * @param code - 错误分类。
   * @param message - 给人读的说明。
   */
  constructor(code: HostErrorCode, message: string) {
    super(message)
    this.name = 'CapabilityHostError'
    this.code = code
  }
}
