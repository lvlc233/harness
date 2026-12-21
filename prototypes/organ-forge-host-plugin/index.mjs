/**
 * organ-forge 宿主插件：工具 forge_organ 把一个缺失的界面写成候选 UI 插件。
 *
 * 候选落在 `<home>/ui-plugin-candidates/<id>/`，不改 live 目录。两种形态：
 * - 只给 title/description/body：生成一张自带的说明卡；
 * - 给 id + client（完整 ESM 源码，默认导出 apply(api)）：写模型自己生成的
 *   真实界面，可选 styles。语法检查失败直接删除候选并报错。
 * 候选是否保留由用户在插件工坊决定。
 */
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const NOTE = '候选已生成；在插件工坊里保留或丢弃'
const KNOWN_FIELDS = new Set(['title', 'description', 'body', 'id', 'client', 'styles'])
const SAFE_ID = /^[a-z0-9][a-z0-9-]{0,47}$/

/** 失败结果统一走这里，保留 `forge_organ: ` 前缀。 */
function fail(message) {
  return { content: `forge_organ: ${message}`, isError: true }
}

/**
 * 校验入参并收窄成 title / description / body / id / client / styles。
 * description 与 body 没给时为 null；给了就原样保留（不 trim）。
 */
function readInput(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { error: '入参必须是对象' }
  }
  for (const key of Object.keys(input)) {
    if (!KNOWN_FIELDS.has(key)) return { error: `未知字段 ${key}` }
  }
  if (typeof input.title !== 'string') return { error: 'title 必填且必须是字符串' }
  const title = input.title.trim()
  if (title === '') return { error: 'title 不能为空' }
  if (title.length > 80) return { error: `title 最多 80 个字符（当前 ${title.length}）` }
  if (input.description !== undefined && typeof input.description !== 'string') {
    return { error: 'description 必须是字符串' }
  }
  if (input.body !== undefined && typeof input.body !== 'string') {
    return { error: 'body 必须是字符串' }
  }
  if (input.id !== undefined && (typeof input.id !== 'string' || !SAFE_ID.test(input.id))) {
    return { error: 'id 必须是 1–48 位小写字母、数字与短横（^[a-z0-9][a-z0-9-]{0,47}$）' }
  }
  if (input.client !== undefined) {
    if (typeof input.client !== 'string' || input.client.trim() === '') {
      return { error: 'client 必须是非空字符串（完整 ESM 源码）' }
    }
    if (input.client.length > 200_000) return { error: 'client 太长（最多 200000 字符）' }
    if (input.id === undefined) return { error: '给 client 时必须同时给 id（render 表的键就是它）' }
  }
  if (input.styles !== undefined) {
    if (typeof input.styles !== 'string') return { error: 'styles 必须是字符串' }
    if (input.styles.length > 60_000) return { error: 'styles 太长（最多 60000 字符）' }
    if (input.client === undefined) return { error: '给 styles 时必须同时给 client' }
  }
  return {
    value: {
      title,
      description: input.description === undefined ? null : input.description,
      body: input.body === undefined ? null : input.body,
      id: input.id === undefined ? null : input.id,
      client: input.client === undefined ? null : input.client,
      styles: input.styles === undefined ? null : input.styles,
    },
  }
}

/** id 形如 forge-<base36 时间戳>-<4位随机>，只用小写字母数字和短横。 */
function makeId() {
  return `forge-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`
}

/** 候选的清单，形状与 UI 插件一致；row id 与候选 id 相同。 */
function manifestOf(id, organ) {
  const description = organ.description === null || organ.description === '' ? organ.title : organ.description
  return {
    name: `@local/${id}`,
    version: '1.0.0',
    private: true,
    description,
    type: 'module',
    newHarness: {
      client: {
        platform: 'web',
        rows: [{ id, slot: 'stage', title: organ.title }],
        external: ['react'],
        ...(organ.styles === null ? {} : { styles: ['styles.css'] }),
      },
    },
  }
}

/**
 * 生成默认的说明卡 client.js：默认导出 apply(api)，返回只含本行的 render 表。
 * 用户给的三段文字全部经 JSON.stringify 嵌成字符串常量，不拼 HTML。
 */
function clientOf(id, organ) {
  return `/**
 * 由 organ-forge 现场生成的候选 UI 插件。
 */
const ID = ${JSON.stringify(id)}
const TITLE = ${JSON.stringify(organ.title)}
const DESCRIPTION = ${JSON.stringify(organ.description)}
const BODY = ${JSON.stringify(organ.body)}

const FONT = '"Noto Serif SC", "Source Han Serif SC", "Songti SC", Georgia, serif'
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'

export default function apply(api) {
  const h = api.h
  function render() {
    return h('article', {
      'data-organ-forge': ID,
      style: {
        background: '#fffdf7',
        color: '#27231c',
        border: '1px solid #e6ddcb',
        borderRadius: '10px',
        boxShadow: '0 1px 2px rgba(74, 58, 34, 0.06), 0 10px 28px rgba(74, 58, 34, 0.06)',
        padding: '24px 28px',
        maxWidth: '720px',
        fontFamily: FONT,
        boxSizing: 'border-box',
      },
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' } },
        h('span', {
          style: {
            fontSize: '11px',
            letterSpacing: '0.08em',
            color: '#8a7a5f',
            background: '#f6efe0',
            border: '1px solid #e8dcc4',
            borderRadius: '999px',
            padding: '2px 10px',
            whiteSpace: 'nowrap',
          },
        }, '由 Agent 现场生成'),
        h('span', { style: { fontSize: '11px', color: '#b3a68e', fontFamily: MONO } }, ID)),
      h('h2', { style: { margin: '0 0 8px', fontSize: '22px', lineHeight: 1.35, fontWeight: 600 } }, TITLE),
      DESCRIPTION === null || DESCRIPTION === ''
        ? null
        : h('p', { style: { margin: '0 0 4px', fontSize: '14px', lineHeight: 1.7, color: '#6d6250' } }, DESCRIPTION),
      BODY === null || BODY === ''
        ? null
        : h('div', {
            style: {
              marginTop: '16px',
              paddingTop: '16px',
              borderTop: '1px solid #eee4d2',
              fontSize: '14px',
              lineHeight: 1.8,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            },
          }, BODY))
  }
  return { render: { [ID]: render } }
}
`
}

/**
 * 把模型给的 client 源码语法检查一遍。只做 node --check，不执行任意代码。
 * @returns 错误文本；通过时为 null。
 */
function syntaxErrorOf(dir) {
  const checked = spawnSync(process.execPath, ['--check', join(dir, 'client.js')], { encoding: 'utf8' })
  if (checked.status === 0) return null
  return (checked.stderr || checked.error?.message || 'node --check 失败').trim()
}

export function apply(ctx, api) {
  return ctx.tools.declare({
    name: 'forge_organ',
    description: 'Agent 发现当前会话缺一个可复用的界面时，造一个候选 UI 插件；用户会在插件工坊试穿/丢弃。只写候选到 <home>/ui-plugin-candidates/<id>/，不安装插件、不改 .harness。默认只给 title/description/body 生成说明卡；要造真实界面，给 id 与 client（完整 ESM 源码，默认导出 apply(api)，返回 { render: { [id]: component } }，界面用 api.h 画），可选 styles（写 styles.css）。成功返回候选 id 与标题。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '表面标题，trim 后 1–80 个字符' },
        description: { type: 'string', description: '说明，可省略' },
        body: { type: 'string', description: '默认说明卡的正文，可省略' },
        id: { type: 'string', description: '自定义时的插件行 id（小写字母/数字/短横）；给了 client 必填，也是 render 表的键' },
        client: { type: 'string', description: '可选：完整 ESM 客户端源码；默认导出 apply(api) => { render: { [id]: component } }' },
        styles: { type: 'string', description: '可选：client 配套的 CSS 源文，写为 styles.css' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    async execute(input) {
      const parsed = readInput(input)
      if (parsed.error !== undefined) return fail(parsed.error)
      const organ = parsed.value
      const id = organ.id ?? makeId()
      const dir = join(api.home, 'ui-plugin-candidates', id)
      if (await lstat(dir).then(() => true).catch(() => false)) {
        return fail(`候选 ${id} 已存在`)
      }
      try {
        await mkdir(dir, { recursive: true })
        const source = organ.client ?? clientOf(id, organ)
        await writeFile(join(dir, 'client.js'), source, 'utf8')
        await writeFile(join(dir, 'package.json'), JSON.stringify(manifestOf(id, organ), null, 2) + '\n', 'utf8')
        if (organ.styles !== null) await writeFile(join(dir, 'styles.css'), organ.styles, 'utf8')
        const syntaxError = organ.client === null ? null : syntaxErrorOf(dir)
        if (syntaxError !== null) {
          await rm(dir, { recursive: true, force: true })
          return fail(`client.js 语法检查失败：${syntaxError}`)
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        await rm(dir, { recursive: true, force: true }).catch(() => {})
        return fail(`写入候选 ${dir} 失败：${reason}`)
      }
      return { content: JSON.stringify({ id, title: organ.title, note: NOTE }) }
    },
  })
}
