/**
 * 守护触发器表面：读宿主 record view `triggers`，展示触发器快照。
 *
 * 创建与取消由 Agent 调 trigger_create / trigger_cancel 工具完成；这里只看
 * 真实快照。读取失败显示原文，不当成空列表。
 */
export default function apply(api) {
  const { React, h } = api
  const { useCallback, useEffect, useState } = React

  async function read() {
    const response = await fetch('/api/record-views/triggers', { cache: 'no-store' })
    if (!response.ok) {
      let detail = String(response.status)
      try {
        const body = await response.json()
        detail = body?.error?.message ?? body?.error ?? detail
      } catch {
        // 错误正文可能不是 JSON，保留状态码。
      }
      throw new Error(`${response.status} ${detail}`)
    }
    const body = await response.json()
    if (!Array.isArray(body?.triggers)) throw new Error('record view 返回里没有 triggers 数组')
    return {
      triggers: body.triggers,
      restoreError: typeof body.restoreError === 'string' ? body.restoreError : '',
    }
  }

  function Board() {
    const [data, setData] = useState()
    const [error, setError] = useState()
    const rows = data?.triggers

    const refresh = useCallback(async () => {
      try {
        setData(await read())
        setError(undefined)
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    }, [])

    useEffect(() => {
      void refresh()
      const timer = window.setInterval(() => void refresh(), 3000)
      return () => window.clearInterval(timer)
    }, [refresh])

    const head = h('header', { className: 'tg-head' },
      h('div', null,
        h('div', { className: 'tg-kicker' }, '守护触发器'),
        h('h1', { className: 'tg-title' }, '有变化，就叫醒我'),
        h('p', { className: 'tg-sub' }, '按会话落盘的文件监听：重启后自动恢复。让 Agent 用 trigger_create 建一个：“foo.md 变了就提醒我”。')),

      h('button', { type: 'button', className: 'tg-btn', onClick: () => void refresh() }, '刷新'))

    if (error !== undefined) {
      return h('div', { className: 'tg-wrap' }, head,
        h('div', { className: 'tg-error' }, '触发器读取失败：' + error))
    }
    if (data === undefined) {
      return h('div', { className: 'tg-wrap' }, head, h('p', { className: 'tg-muted' }, '正在读取触发器…'))
    }
    const restoreWarning = data.restoreError === ''
      ? null
      : h('div', { className: 'tg-error' }, '恢复触发器失败：' + data.restoreError)
    if (rows.length === 0) {
      return h('div', { className: 'tg-wrap' }, head, restoreWarning,
        h('div', { className: 'tg-empty' },
          h('strong', null, '还没有触发器'),
          h('p', null, '在对话里对 Agent 说：“监听 notes.md，变了就用这个文件的内容做一次总结”，它调用 trigger_create 后这里就会出现。')))
    }
    return h('div', { className: 'tg-wrap' }, head, restoreWarning,
      h('div', { className: 'tg-list' },
        rows.map((row) => h('article', { className: 'tg-row', key: row.id },
          h('div', { className: 'tg-row-head' },
            h('strong', null, row.id),
            h('span', { className: 'tg-status' }, row.lastError ? '最近一次失败' : '监听中')),
          h('div', { className: 'tg-path' }, row.path),
          h('div', { className: 'tg-prompt' }, row.prompt),
          h('div', { className: 'tg-meta' },
            '已触发 ' + row.firedCount + ' 次' +
            (row.lastFiredAt ? ' · 最近 ' + row.lastFiredAt : '') +
            (row.lastError ? ' · ' + row.lastError : ''))))))
  }

  return { render: { triggers: Board } }
}
