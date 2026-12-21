import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act, createElement as h } from 'react'
import type { Session } from '@new-harness/client-ui-core/types'

test('未加载的历史和损坏的会话在侧栏与面板保持同步，单删只在确认后执行', async (t) => {
  const { window } = new JSDOM('<main></main>', { url: 'http://localhost/' })
  const { document, location, localStorage } = window
  Object.assign(globalThis, { window, document, location, localStorage, React, IS_REACT_ACT_ENVIRONMENT: true })
  const { createRoot } = await import('react-dom/client')
  const { useUIStore } = await import('@new-harness/client-ui-core/store')
  const { SessionRail } = await import('../src/ui/SessionRail.tsx')
  const { SessionsSurface } = await import('../src/surfaces/content/sessions.tsx')
  const { SurfaceProvider } = await import('../src/runtime/surfaces.tsx')
  const root = createRoot(document.querySelector('main')!)
  t.after(async () => {
    await act(async () => root.unmount())
    window.close()
  })

  const base: Session = {
    id: 'current', projectId: 'local', title: '当前对话', updatedAt: 1, status: 'idle',
    pinned: false, messages: [], changes: [], model: 'test', approvalPolicy: 'ask',
    tokens: { input: 0, output: 0 }, contextUsed: 0,
  }
  const sessions: Session[] = [
    base,
    { ...base, id: 'broken', title: '损坏记录', updatedAt: 2, status: 'error', loadError: 'invalid header' },
    { ...base, id: 'history', title: '未打开的历史', updatedAt: 3 },
  ]
  const removed: string[] = []
  const refresh = t.mock.fn(async () => {})
  useUIStore.setState({
    sessions, activeProjectId: 'local', activeSessionId: base.id, sessionsLoaded: true,
    refreshSessions: refresh,
    deleteSession: async (id) => {
      removed.push(id)
      if (id === 'broken') throw new Error('writer busy')
      useUIStore.setState((state) => ({ sessions: state.sessions.filter((session) => session.id !== id) }))
    },
  })
  await act(async () => {
    root.render(h(SurfaceProvider, { defs: [], children: [
      h(SessionRail, { key: 'rail' }),
      h(SessionsSurface, { key: 'sheet', close: () => {}, params: {} }),
    ] }))
  })

  const rail = document.querySelector('aside')!
  const sheet = document.querySelector('section')!
  for (const view of [rail, sheet]) {
    assert.match(view.textContent!, /未打开的历史.*损坏记录.*当前对话/s)
  }
  assert.equal(refresh.mock.callCount(), 1)
  const click = async (view: Element, label: string) => {
    const button = [...view.querySelectorAll('button')].find((entry) =>
      entry.getAttribute('aria-label')?.startsWith(label) || entry.textContent === label)
    assert.ok(button, label)
    await act(async () => button.click())
  }
  await click(rail, '删除会话 未打开的历史')
  assert.equal(document.activeElement?.textContent, '取消')
  await click(rail, '取消')
  assert.deepEqual(removed, [])
  await click(sheet, '删除会话 未打开的历史')
  await click(sheet, '确认删除')
  assert.deepEqual(removed, ['history'])
  for (const view of [rail, sheet]) assert.doesNotMatch(view.textContent!, /未打开的历史/)
  await click(rail, '删除会话 损坏记录')
  await click(rail, '确认删除')
  assert.match(rail.querySelector('[role="alert"]')!.textContent!, /writer busy/)
  for (const view of [rail, sheet]) assert.match(view.textContent!, /损坏记录/)
})
