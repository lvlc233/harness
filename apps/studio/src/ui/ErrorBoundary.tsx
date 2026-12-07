import { Component, type ErrorInfo, type ReactNode } from 'react'

interface ErrorBoundaryProps {
  readonly children: ReactNode
  /** 自定义失败界面；缺省显示一行错误。 */
  readonly fallback?: (error: Error) => ReactNode
}

interface ErrorBoundaryState {
  readonly error?: Error
}

/**
 * 一个表面的错误边界：插件或数据渲染崩掉只坏这一块，不推进整页。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {}

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[studio] 表面渲染失败', error, info.componentStack)
  }

  override render(): ReactNode {
    if (this.state.error !== undefined) {
      if (this.props.fallback !== undefined) return this.props.fallback(this.state.error)
      return (
        <div className="surface-error" role="alert">
          <b>这个表面没有渲染出来</b>
          <span>{this.state.error.message}</span>
        </div>
      )
    }
    return this.props.children
  }
}
