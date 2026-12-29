/** Explicit user-invoked plugin analysis of recorded text; never used by a read view. */
import { Service, type Context } from 'cordis'

/** Handler of an explicitly requested record snapshot analysis. */
export type RecordActionHandler = (
  events: readonly unknown[],
  request: { readonly sessionId: string; readonly args: unknown; readonly signal: AbortSignal },
) => Promise<unknown>

/** Scoped registration for explicitly invoked record actions. */
export class RecordActions extends Service {
  private readonly handlers = new Map<string, RecordActionHandler>()

  constructor(ctx: Context) {
    super(ctx, 'recordActions')
  }

  /**
   * Register an action in the plugin scope.
   * @param name - Stable action id.
   * @param handler - Analysis handler.
   * @returns Scope disposer.
   */
  register(name: string, handler: RecordActionHandler): () => void {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error('Invalid record action name')
    if (this.handlers.has(name)) throw new Error(`record action "${name}" is already registered`)
    this.handlers.set(name, handler)
    return () => { if (this.handlers.get(name) === handler) this.handlers.delete(name) }
  }

  /**
   * Whether an action is currently registered.
   * @param name - Action id.
   * @returns Whether the handler exists.
   */
  has(name: string): boolean {
    return this.handlers.has(name)
  }

  /**
   * Execute the named action using the selected record snapshot.
   * @param name - Action id.
   * @param events - Selected record snapshot.
   * @param request - Session id, action inputs and cancellation signal.
   * @returns Result of the registered handler.
   */
  async run(name: string, events: readonly unknown[], request: Parameters<RecordActionHandler>[1]): Promise<unknown> {
    const handler = this.handlers.get(name)
    if (handler === undefined) throw new Error(`record action "${name}" is not registered`)
    request.signal.throwIfAborted()
    return await handler(events, request)
  }
}

declare module 'cordis' {
  interface Context {
    recordActions: RecordActions
  }
}
