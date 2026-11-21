/**
 * 上下文：每一步模型看见的指令与工具清单。
 *
 * 它只管组装：有序的 section、变量替换、工具 schema 的顺序。
 * 消息历史来自会话；发送归驱动循环；这里不碰。
 */
import type { Component, Context } from "cordis"
import type { ToolDefinition } from "../tools/contract.ts"
import type { Scope } from "../scope/index.ts"
import { isWithin } from "../scope/index.ts"

export interface PromptSection {
  readonly name: string
  readonly order: number
  readonly text: string
}

export interface RenderedPrompt {
  readonly system: string
  readonly tools: readonly ToolDefinition[]
  readonly variables: Readonly<Record<string, string>>
}

export class PromptRegistry {
  private readonly sections: { section: PromptSection; scope?: Scope }[] = []
  private readonly variables = new Map<string, { value: string; scope?: Scope }>()

  /** 加一节系统提示；带 scope 的只对该域及其后代可见。 */
  add(section: PromptSection, scope?: Scope): () => boolean {
    const entry = { section, scope }
    this.sections.push(entry)
    scope?.track()
    return () => {
      const index = this.sections.indexOf(entry)
      if (index < 0) return false
      this.sections.splice(index, 1)
      return true
    }
  }

  variable(name: string, value: string, scope?: Scope): () => boolean {
    const entry = { value, scope }
    this.variables.set(name, entry)
    scope?.track()
    return () => this.variables.delete(name)
  }

  render(viewer?: Scope, tools: readonly ToolDefinition[] = []): RenderedPrompt {
    const visible = (owner?: Scope) => !owner || !viewer ? true : isWithin(viewer, owner)
    const variables: Record<string, string> = {}
    for (const [name, entry] of this.variables) {
      if (visible(entry.scope)) variables[name] = entry.value
    }
    const system = this.sections
      .filter(entry => visible(entry.scope))
      .sort((left, right) => left.section.order - right.section.order)
      .map(entry => renderText(entry.section.text, variables))
      .filter(text => text.length > 0)
      .join("\n\n")
    return { system, tools, variables }
  }
}

function renderText(template: string, variables: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, name: string) => {
    if (!Object.hasOwn(variables, name)) throw new Error(`未解析的变量：${name}`)
    return variables[name]!
  })
}

declare module "cordis" {
  interface Context {
    prompt?: PromptRegistry
  }
}

export function contextPlugin(): Component {
  return {
    name: "context",
    apply(ctx: Context) {
      ctx.reflect.provide("prompt", new PromptRegistry())
    },
  }
}
