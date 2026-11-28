import { Component, type ErrorInfo, type ReactNode } from 'react'

/** 单个 UI 行的错误边界：一行崩了只丢这一行，其它行照常渲染。 */
export class RowErrorBoundary extends Component<{ readonly children: ReactNode }, { readonly failed: boolean }> {
  state = { failed: false }

  /**
   * 渲染抛错后切到降级状态。
   * @returns 下一次渲染的 state。
   */
  static getDerivedStateFromError(): { readonly failed: boolean } {
    return { failed: true }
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
   * 正常时渲染子节点，出错后渲染空。
   * @returns 子节点或 null。
   */
  render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}
