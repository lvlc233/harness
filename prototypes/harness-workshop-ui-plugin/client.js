/**
 * 插件工坊的 Studio 表面：stage 整页。
 * 所有数据都走宿主的工坊接口，不读写插件目录：
 *   GET  /api/ui-plugins/workshop
 *   POST /api/ui-plugins/workshop/forge | keep | discard | remove
 * 候选是给 Agent 用的“候选器官”，保留后才进入已安装；保留与移除由宿主热替换表面。
 */

const API = '/api/ui-plugins/workshop'

/** 把 createdAt 排成可读时间；解析不了就原样显示，不猜。 */
function formatTime(value) {
  if (value === null || value === undefined || value === '') return '时间未知'
  let date = null
  if (typeof value === 'number' && Number.isFinite(value)) {
    date = new Date(value < 1e12 ? value * 1000 : value)
  } else if (typeof value === 'string') {
    date = new Date(value)
  }
  if (date === null || Number.isNaN(date.getTime())) return String(value)
  const pad = (part) => String(part).padStart(2, '0')
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

/** 失败时取服务端给的原文；没有结构化字段就用响应正文，再没有才是 HTTP 状态。 */
async function readError(response) {
  let raw = ''
  try {
    raw = await response.text()
  } catch (failure) {
    raw = ''
  }
  if (raw.trim() !== '') {
    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch (failure) {
      parsed = null
    }
    if (parsed !== null && typeof parsed === 'object') {
      if (typeof parsed.error === 'string' && parsed.error !== '') return parsed.error
      if (typeof parsed.message === 'string' && parsed.message !== '') return parsed.message
    }
    const text = raw.trim()
    if (text !== '') return text
  }
  return 'HTTP ' + response.status
}

function messageOf(cause) {
  return cause instanceof Error ? cause.message : String(cause)
}

function textOr(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value : fallback
}

export default function apply(api) {
  const { React, h } = api
  const { useCallback, useEffect, useRef, useState } = React

  function CandidateCard({ item, busy, runAction }) {
    const keepKey = 'keep:' + item.id
    const discardKey = 'discard:' + item.id
    return h('article', { className: 'ws-card' },
      h('div', { className: 'ws-card-main' },
        h('div', { className: 'ws-card-top' },
          h('h4', { className: 'ws-card-title' }, textOr(item.title, '（未命名）')),
          h('time', {
            className: 'ws-card-time',
            dateTime: typeof item.createdAt === 'string' ? item.createdAt : undefined,
            title: item.createdAt === null || item.createdAt === undefined ? undefined : String(item.createdAt),
          }, formatTime(item.createdAt))),
        h('code', { className: 'ws-card-id' }, item.id),
        h('p', { className: 'ws-card-desc' + (typeof item.description === 'string' && item.description.trim() !== '' ? '' : ' is-empty') },
          textOr(item.description, '暂无描述'))),
      h('div', { className: 'ws-card-actions' },
        h('button', {
          type: 'button',
          className: 'ws-btn ws-btn-primary',
          disabled: busy !== null,
          onClick: () => void runAction(keepKey, '保留', '/keep', item.id,
            '已保留「' + textOr(item.title, item.id) + '」。Studio 会热替换表面；命令中心（Ctrl+K）里按标题能搜到。'),
        }, busy === keepKey ? '保留中…' : '试穿（保留）'),
        h('button', {
          type: 'button',
          className: 'ws-btn',
          disabled: busy !== null,
          onClick: () => void runAction(discardKey, '丢弃', '/discard', item.id,
            '已丢弃候选「' + textOr(item.title, item.id) + '」。'),
        }, busy === discardKey ? '丢弃中…' : '丢弃')))
  }

  function InstalledCard({ item, busy, runAction }) {
    const removeKey = 'remove:' + item.id
    return h('article', { className: 'ws-card' },
      h('div', { className: 'ws-card-main' },
        h('div', { className: 'ws-card-top' },
          h('h4', { className: 'ws-card-title' }, textOr(item.title, '（未命名）'))),
        h('code', { className: 'ws-card-id' }, item.id),
        h('p', { className: 'ws-card-desc' + (typeof item.description === 'string' && item.description.trim() !== '' ? '' : ' is-empty') },
          textOr(item.description, '暂无描述'))),
      h('div', { className: 'ws-card-actions' },
        h('button', {
          type: 'button',
          className: 'ws-btn ws-btn-quiet-danger',
          disabled: busy !== null,
          onClick: () => void runAction(removeKey, '移除', '/remove', item.id,
            '已移除「' + textOr(item.title, item.id) + '」。Studio 会热替换表面。'),
        }, busy === removeKey ? '移除中…' : '移除')))
  }

  function Workshop() {
    const [data, setData] = useState(null)
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState(null)
    const [busy, setBusy] = useState(null)
    const [actionError, setActionError] = useState(null)
    const [notice, setNotice] = useState(null)
    const [titleDraft, setTitleDraft] = useState('')
    const [descriptionDraft, setDescriptionDraft] = useState('')
    const [bodyDraft, setBodyDraft] = useState('')
    const loadSeq = useRef(0)

    const load = useCallback(async () => {
      const seq = ++loadSeq.current
      setLoading(true)
      try {
        const response = await fetch(API, { cache: 'no-store' })
        if (!response.ok) throw new Error(await readError(response))
        const payload = await response.json()
        if (payload === null || typeof payload !== 'object' ||
          !Array.isArray(payload.installed) || !Array.isArray(payload.candidates)) {
          throw new Error('工坊返回的数据缺少 installed / candidates 列表')
        }
        if (seq !== loadSeq.current) return
        setData({ installed: payload.installed, candidates: payload.candidates })
        setLoadError(null)
      } catch (cause) {
        if (seq !== loadSeq.current) return
        setLoadError(messageOf(cause))
      } finally {
        if (seq === loadSeq.current) setLoading(false)
      }
    }, [])

    useEffect(() => {
      void load()
    }, [load])

    async function runAction(key, label, path, id, successText) {
      if (busy !== null) return
      setBusy(key)
      setActionError(null)
      setNotice(null)
      try {
        const response = await fetch(API + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        })
        if (!response.ok) throw new Error(await readError(response))
        setNotice(successText)
        await load()
      } catch (cause) {
        setActionError(label + '失败：' + messageOf(cause))
      } finally {
        setBusy(null)
      }
    }

    async function forge(event) {
      event.preventDefault()
      const title = titleDraft.trim()
      if (title === '' || busy !== null) return
      setBusy('forge')
      setActionError(null)
      setNotice(null)
      const payload = { title }
      const description = descriptionDraft.trim()
      if (description !== '') payload.description = description
      if (bodyDraft.trim() !== '') payload.body = bodyDraft
      try {
        const response = await fetch(API + '/forge', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        if (!response.ok) throw new Error(await readError(response))
        let created = null
        try {
          created = await response.json()
        } catch (failure) {
          throw new Error('生成候选的返回不是合法 JSON：' + messageOf(failure))
        }
        // 宿主的 forge 可以返回候选本身，也可以包在 { candidate } 里。
        const candidate = created !== null && typeof created === 'object' && created.candidate !== undefined
          ? created.candidate
          : created
        const candidateTitle = candidate !== null && typeof candidate === 'object'
          ? textOr(candidate.title, title)
          : title
        setTitleDraft('')
        setDescriptionDraft('')
        setBodyDraft('')
        setNotice('已生成候选「' + candidateTitle + '」。保留后才会进入已安装。')
        await load()
      } catch (cause) {
        setActionError('生成候选失败：' + messageOf(cause))
      } finally {
        setBusy(null)
      }
    }

    function refresh() {
      if (loading || busy !== null) return
      setActionError(null)
      setNotice(null)
      void load()
    }

    const installed = data === null ? [] : data.installed
    const candidates = data === null ? [] : data.candidates

    return h('div', { className: 'ws-root' },
      h('header', { className: 'ws-top' },
        h('div', { className: 'ws-top-text' },
          h('p', { className: 'ws-eyebrow' }, 'PLUGIN WORKSHOP'),
          h('h2', { className: 'ws-heading' }, '新造一个界面'),
          h('p', { className: 'ws-lede' },
            '写下一个界面想做什么，先生成给 Agent 用的“候选器官”；试穿满意后保留，它才进入已安装。')),
        h('button', {
          type: 'button',
          className: 'ws-btn ws-refresh',
          disabled: loading || busy !== null,
          onClick: refresh,
        }, loading ? '读取中…' : '刷新')),

      data !== null && loadError !== null
        ? h('div', { className: 'ws-banner ws-banner-error', role: 'alert' },
            h('p', null, '读取工坊失败：' + loadError),
            h('button', { type: 'button', className: 'ws-btn', disabled: loading || busy !== null, onClick: refresh }, '重试'))
        : null,

      data === null
        ? (loading
            ? h('div', { className: 'ws-state' }, h('span', { className: 'ws-spinner', 'aria-hidden': true }), '正在读取工坊…')
            : h('div', { className: 'ws-error-card', role: 'alert' },
                h('p', { className: 'ws-error-title' }, '读取工坊失败'),
                h('p', { className: 'ws-error-text' }, loadError === null ? '没有拿到工坊数据。' : loadError),
                h('div', { className: 'ws-error-actions' },
                  h('button', { type: 'button', className: 'ws-btn ws-btn-primary', disabled: loading, onClick: refresh }, '重试'))))
        : h(React.Fragment, null,
            h('form', { className: 'ws-forge', onSubmit: forge },
              h('div', { className: 'ws-fields' },
                h('label', { className: 'ws-field' },
                  h('span', { className: 'ws-label' }, '标题', h('em', { className: 'ws-optional' }, '必填')),
                  h('input', {
                    type: 'text',
                    className: 'ws-input',
                    value: titleDraft,
                    placeholder: '例如：用量日历',
                    'aria-required': 'true',
                    disabled: busy === 'forge',
                    onChange: (event) => setTitleDraft(event.target.value),
                  })),
                h('label', { className: 'ws-field' },
                  h('span', { className: 'ws-label' }, '描述', h('em', { className: 'ws-optional' }, '选填')),
                  h('input', {
                    type: 'text',
                    className: 'ws-input',
                    value: descriptionDraft,
                    placeholder: '一句话说明这个界面做什么',
                    disabled: busy === 'forge',
                    onChange: (event) => setDescriptionDraft(event.target.value),
                  })),
                h('label', { className: 'ws-field ws-field-wide' },
                  h('span', { className: 'ws-label' }, '正文', h('em', { className: 'ws-optional' }, '选填')),
                  h('textarea', {
                    className: 'ws-textarea',
                    value: bodyDraft,
                    rows: 4,
                    placeholder: '布局、数据来源、交互细节，交给 Agent 去实现…',
                    disabled: busy === 'forge',
                    onChange: (event) => setBodyDraft(event.target.value),
                  }))),
              h('div', { className: 'ws-forge-foot' },
                h('p', { className: 'ws-footnote' },
                  '候选不会直接加载；点候选卡上的「试穿（保留）」后才会安装成 UI 插件。'),
                h('button', {
                  type: 'submit',
                  className: 'ws-btn ws-btn-primary ws-forge-submit',
                  disabled: busy !== null || titleDraft.trim() === '',
                }, busy === 'forge' ? '正在生成…' : '生成候选'))),

            actionError !== null
              ? h('div', { className: 'ws-banner ws-banner-error', role: 'alert' }, h('p', null, actionError))
              : null,
            notice !== null
              ? h('div', { className: 'ws-banner ws-banner-notice', role: 'status' }, h('p', null, notice))
              : null,

            h('section', { className: 'ws-section' },
              h('div', { className: 'ws-section-head' },
                h('div', { className: 'ws-section-title-row' },
                  h('h3', { className: 'ws-section-title' }, '候选'),
                  h('span', { className: 'ws-count' }, String(candidates.length))),
                h('p', { className: 'ws-section-hint' }, '给 Agent 用的候选器官 · 点「试穿（保留）」后才进入已安装。')),
              candidates.length === 0
                ? h('div', { className: 'ws-empty' },
                    h('p', { className: 'ws-empty-title' }, '还没有候选'),
                    h('p', { className: 'ws-empty-hint' }, '在上面的「新造一个界面」里写下标题，生成第一个候选器官。'))
                : h('div', { className: 'ws-list' },
                    candidates.map((item) => h(CandidateCard, { key: item.id, item, busy, runAction })))),

            h('section', { className: 'ws-section' },
              h('div', { className: 'ws-section-head' },
                h('div', { className: 'ws-section-title-row' },
                  h('h3', { className: 'ws-section-title' }, '已安装'),
                  h('span', { className: 'ws-count' }, String(installed.length))),
                h('p', { className: 'ws-section-hint' },
                  '保留或移除后，Studio 会热替换表面；命令中心（Ctrl+K）里按标题能搜到新表面。')),
              installed.length === 0
                ? h('div', { className: 'ws-empty' },
                    h('p', { className: 'ws-empty-title' }, '还没有已安装的界面'),
                    h('p', { className: 'ws-empty-hint' }, '在候选卡上点「试穿（保留）」，它就会装进这里。'))
                : h('div', { className: 'ws-list' },
                    installed.map((item) => h(InstalledCard, { key: item.id, item, busy, runAction })))))
    )
  }

  return { render: { workshop: () => h(Workshop) } }
}
