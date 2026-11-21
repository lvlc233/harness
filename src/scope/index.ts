/**
 * 作用域：一块注册生命周期，挂在 Cordis 的 Context 上。
 *
 * 作用是给每个 agent（或别的分组）一块自己的注册世界：注册进去的东西
 * 随域一起消失；父域能看见子域的活动，子域看不见父域的贡献。
 *
 * 它只是一段库：不认识 agent、工具、消息，只管"谁贡献了什么、什么时候撤"。
 */
import type { Context } from "cordis"

const SCOPE_KEY = Symbol("harness.scope")

declare module "cordis" {
  interface Context {
    [SCOPE_KEY]?: Scope
  }
}

type Disposer = () => void | Promise<void>

export interface Scope {
  /** 这块域的主键：通常就是 agent 本身。 */
  readonly key: unknown
  readonly label: string
  /** 带域标记的 Context；注册表按它认出贡献属于哪个域。 */
  readonly ctx: Context
  /** 域里还有没有活着的注册（含子域）。 */
  readonly active: boolean
  /** 父域；根域没有。 */
  readonly parent: Scope | null
  /** 建一个子域；子域随父域一起销毁。 */
  createChild(key: unknown, label?: string): Scope
  /** 登记一项贡献，返回撤销函数；撤销会同时减少活动计数。 */
  track(): () => boolean
  /** 登记一个销毁动作。 */
  onDispose(disposer: Disposer): () => boolean
  dispose(): void
}

class ScopeImpl implements Scope {
  readonly ctx: Context
  readonly children = new Set<ScopeImpl>()
  private disposers = new Set<{ run: Disposer; owner: ScopeImpl }>()
  private tracked = 0
  private disposed = false

  constructor(
    readonly key: unknown,
    readonly label: string,
    readonly parent: ScopeImpl | null,
    parentCtx: Context,
  ) {
    this.ctx = parentCtx.extend({ [SCOPE_KEY]: this })
    parent?.children.add(this)
  }

  get active(): boolean {
    if (this.disposed) return false
    if (this.tracked > 0) return true
    for (const child of this.children) if (child.active) return true
    return false
  }

  createChild(key: unknown, label = this.label): Scope {
    if (this.disposed) throw new Error(`作用域已销毁：${this.label}`)
    return new ScopeImpl(key, label, this, this.ctx)
  }

  track(): () => boolean {
    if (this.disposed) throw new Error(`作用域已销毁：${this.label}`)
    this.tracked += 1
    let done = false
    return () => {
      if (done || this.disposed) return false
      done = true
      this.tracked -= 1
      return true
    }
  }

  onDispose(disposer: Disposer): () => boolean {
    if (this.disposed) throw new Error(`作用域已销毁：${this.label}`)
    const entry = { run: disposer, owner: this }
    this.disposers.add(entry)
    return () => this.disposers.delete(entry)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const child of [...this.children]) child.dispose()
    this.children.clear()
    for (const entry of this.disposers) {
      try {
        const result = entry.run()
        if (result instanceof Promise) result.catch(error => queueMicrotask(() => { throw error }))
      } catch (error) {
        queueMicrotask(() => { throw error })
      }
    }
    this.disposers.clear()
    this.tracked = 0
    this.parent?.children.delete(this)
  }
}

/** 从一个 Context 或另一个域下面开一块域。 */
export function createScope(parent: Context | Scope, key: unknown, label = "scope"): Scope {
  if (isScope(parent)) {
    return parent.createChild(key, label)
  }
  return new ScopeImpl(key, label, null, parent)
}

export function isScope(value: unknown): value is Scope {
  return typeof value === "object" && value !== null && "createChild" in value && "track" in value
}

/** 从 Context 上取它所属的域；根上下文没有。 */
export function scopeOf(ctx: Context): Scope | undefined {
  return ctx[SCOPE_KEY]
}

/** scope 是不是 ancestor 本身或它的后代。 */
export function isWithin(scope: Scope, ancestor: Scope): boolean {
  let cursor: Scope | null = scope
  while (cursor) {
    if (cursor === ancestor) return true
    cursor = cursor.parent
  }
  return false
}
