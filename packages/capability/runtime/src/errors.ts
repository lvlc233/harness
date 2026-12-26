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

/** 加载能力目录时的失败分类。 */
export type CapabilityLoadErrorCode =
  | 'root-unreadable'
  | 'manifest-unreadable'
  | 'manifest-invalid'
  | 'server-unreadable'
  | 'server-import-failed'
  | 'handler-missing'
  | 'client-unreadable'
  | 'duplicate-id'

/**
 * 一个能力目录不能加载：点名出问题的目录与失败分类，不做静默跳过。
 */
export class CapabilityLoadError extends Error {
  /** 失败分类。 */
  readonly code: CapabilityLoadErrorCode

  /** 出问题的目录（根目录不可读时是根目录本身）。 */
  readonly dir: string

  /**
   * @param code - 失败分类。
   * @param dir - 出问题的目录。
   * @param message - 给人读的说明。
   * @param options - 底层原因。
   */
  constructor(code: CapabilityLoadErrorCode, dir: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CapabilityLoadError'
    this.code = code
    this.dir = dir
  }
}
