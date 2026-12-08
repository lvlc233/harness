/**
 * harness.notes 的 server 半边。
 *
 * 只通过 ctx.state.read 读状态，返回值交给 executor 整体替换；不直接写文件，
 * 也不知道自己正在 live 还是 preview 命名空间里——隔离由宿主按 activation 决定。
 */

/**
 * 把状态里的笔记数组取出来；形状不对时按空处理（首次运行没有状态）。
 * @param {unknown} state - 当前状态。
 * @returns {Array<{ id: string, text: string, at: number }>} 笔记。
 */
const notesOf = (state) => {
  if (typeof state !== 'object' || state === null) return []
  if (!Array.isArray(state.notes)) return []
  return state.notes
}

export const actions = {
  'harness.notes.add': async (ctx, args) => {
    const notes = notesOf(ctx.state.read())
    const note = { id: `note-${Date.now()}-${notes.length}`, text: String(args.text), at: Date.now() }
    return {
      receipt: '已记下',
      result: { note },
      state: { notes: [...notes, note] },
      undoArgs: { id: note.id },
    }
  },

  'harness.notes.remove': async (ctx, args) => {
    const notes = notesOf(ctx.state.read())
    const next = notes.filter((note) => note.id !== args.id)
    return {
      receipt: next.length === notes.length ? '没有找到那条笔记' : '已删除',
      state: { notes: next },
    }
  },

  'harness.notes.search': async (ctx, args) => {
    const query = String(args.query).toLowerCase()
    const notes = notesOf(ctx.state.read()).filter((note) => String(note.text).toLowerCase().includes(query))
    return {
      receipt: notes.length === 0 ? '没有找到相关笔记' : `找到 ${notes.length} 条笔记`,
      result: { notes },
    }
  },

  'harness.notes.list': async (ctx) => {
    const notes = notesOf(ctx.state.read())
    return { receipt: `${notes.length} 条笔记`, result: { notes } }
  },
}
