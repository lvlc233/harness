/**
 * harness.notes 的 client 半边。
 *
 * 宿主把 React/h 传进来；组件只渲染 props.state 并调用 props.invoke，不持有
 * 业务状态，也不假设自己画在页面哪个位置。
 */
export const surfaces = {
  panel: (host) => (props) => {
    const { h } = host
    const notes = Array.isArray(props.state?.notes) ? props.state.notes : []
    const query = typeof props.params?.query === 'string' ? props.params.query : ''
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h('p', { style: { margin: 0, color: 'var(--text-3)', fontSize: '12px' } },
        `${notes.length} 条笔记${query === '' ? '' : ` · 筛选「${query}」`}`),
      notes.length === 0
        ? h('p', { style: { margin: 0, color: 'var(--text-2)', fontSize: '13px' } }, '还没有笔记。在对话里说“记一下……”。')
        : h('ul', { style: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: '8px' } },
            notes.map((note) => h('li', {
              key: note.id,
              style: { borderTop: '1px solid var(--line)', paddingTop: '8px', fontSize: '13px', lineHeight: 1.55 },
            }, note.text))),
    )
  },
}
