/**
 * 测试用判定桩：宿主在每次发送前都会问一次“这条消息该用哪种方式”，那一步也是
 * 一次真实的模型调用。契约测试关心的是别的行为（队列、审批、用量、轨迹），
 * 不该被这一次多出来的调用打乱脚本，所以统一在 provider 这一层截住。
 *
 * 桩**故意让判定失败**：只回一段正文、不调判定工具。于是宿主按“判不成”处理——
 * 不换方式、按会话当前方式开工、旁边写一行原因。这是三条失败路径里对被测行为
 * 影响最小的一条：不挑方式，也不改会话状态。需要验“判成换了做法”的地方要显式
 * 给脚本，不能靠这个桩冒充。
 *
 * @module tests/judge-stub
 */
import type { LlmProvider, ProviderFactory, StreamEvent } from '@new-harness/llm'

/** 判定工具的固定名字，与 `@new-harness/judge` 保持一致。 */
const DECIDE_TOOL = 'decide_mode'

/**
 * 判断这次调用是不是判定。
 * @param request - provider 收到的请求。
 * @returns 是判定时为 true。
 */
function isJudge(request: Parameters<LlmProvider['stream']>[0]): boolean {
  return request.tools?.some((tool) => tool.name === DECIDE_TOOL) === true
}

/**
 * 把判定那次调用截住，其余原样交给被包装的工厂。
 * @param factory - 原来的 provider 工厂。
 * @returns 包装后的工厂。
 */
export function withJudgeStub(factory: ProviderFactory): ProviderFactory {
  return (route) => {
    const inner = factory(route)
    const provider: LlmProvider = {
      async *stream(request, signal): AsyncGenerator<StreamEvent> {
        if (isJudge(request)) {
          yield { type: 'text-delta', text: '测试桩：不判定' }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        yield* inner.stream(request, signal)
      },
    }
    return provider
  }
}
