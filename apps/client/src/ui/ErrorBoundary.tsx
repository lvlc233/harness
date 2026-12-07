import { Component, type ErrorInfo, type ReactNode } from 'react'

/** 单个 UI 行的错误边界：一行崩了只丢这一行，其它行照常渲染。 */
export class RowErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly failed: boolean; readonly message?: string }
> {
  state: { readonly failed: boolean; readonly message?: string } = { failed: false }

  /**
   * 渲染抛错后切到降级状态，并记住错误消息。
   * @param error - 抛出的错误。
   * @returns 下一次渲染的 state。
   */
  static getDerivedStateFromError(error: unknown): { readonly failed: boolean; readonly message: string } {
    return { failed: true, message: error instanceof Error ? error.message : String(error) }
  }

  /**
   * 把错误留在控制台，不让它冒泡到整个应用。
   * @param error - 抛出的错误。
   * @param info - React 记录的组件栈。
   * @returns 无。
   */
  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ui] UI 行渲染失败', error, info.componentStack)
  }

  /**
   * 正常时渲染子节点，出错后显示可见的错误，不静默吞掉这一行。
   * @returns 子节点或错误提示。
   */
  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <div className="row-error" role="alert">
        <b>这一块渲染失败</b>
        <span>{this.state.message ?? '未知错误'}</span>
      </div>
    )
  }
}
