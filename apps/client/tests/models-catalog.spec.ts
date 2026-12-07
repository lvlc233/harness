/**
 * `/api/models` → 模型下拉的契约：providers 里的模型必须展开进 store.models，
 * 与 default/primaryRoutes 的条目按模型 id 去重；default 仍排第一且只标一次。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

// store.ts 初始化时会读 localStorage、注册 beforeunload，harness-runtime 会读
// location.search；Node 里没有这些浏览器全局，这里只补加载期需要的最小替身。
const scope = globalThis as unknown as Record<string, unknown>
scope.location ??= { search: '' }
scope.window ??= { addEventListener() {}, innerWidth: 1280, setTimeout, clearTimeout }

const { modelsFromCatalog } = await import('@new-harness/client-ui-core/store')

test('/api/models 的 providers 展开进 models 且按 id 去重', () => {
  const catalog = {
    default: { model: 'deepseek-chat', provider: 'deepseek' },
    primaryRoutes: [{ name: 'primary', model: 'deepseek-chat', provider: 'deepseek' }],
    providers: [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        configured: true,
        models: [
          { id: 'deepseek-chat', label: 'DeepSeek Chat' },
          { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner', contextWindow: 64000 },
        ],
      },
      {
        id: 'openai',
        label: 'OpenAI 兼容',
        configured: true,
        models: [{ id: 'deepseek-chat', label: '重复的同一模型' }, { id: 'qwen3.5-32b', label: 'Qwen3.5 32B' }],
      },
    ],
  }

  const models = modelsFromCatalog(catalog)
  const ids = models.map((model) => model.id)

  // 去重：同一个模型 id 只出现一次，provider 目录里的重复条目不会追加。
  assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(ids, ['deepseek-chat', 'deepseek-reasoner', 'qwen3.5-32b'])

  // default/primaryRoutes 的现有行为：default 排第一，且只有它带 isDefault。
  assert.equal(models[0].isDefault, true)
  assert.equal(models.filter((model) => model.isDefault).length, 1)
  // 宿主没报告上下文窗口/价格时保持未知，不用 128000/$0 冒充。
  assert.equal(models[0].context, undefined)
  assert.equal(models[0].priceIn, undefined)
  assert.equal(models[0].priceOut, undefined)

  // providers 里新增的模型带 provider 身份、provider label + model label 的展示名与上下文档位。
  const reasoner = models.find((model) => model.id === 'deepseek-reasoner')
  assert.equal(reasoner?.name, 'DeepSeek Reasoner')
  assert.equal(reasoner?.provider, 'deepseek')
  assert.equal(reasoner?.context, 64000)
  const qwen = models.find((model) => model.id === 'qwen3.5-32b')
  assert.equal(qwen?.provider, 'openai')
  assert.equal(qwen?.name, 'OpenAI 兼容 Qwen3.5 32B')
})
