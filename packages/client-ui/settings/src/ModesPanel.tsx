/**
 * 设置 → 模式：列表 + 契约编辑器 + 校验/保存/删除/另存副本。
 *
 * 校验顺序是本地结构检查 → `POST /api/modes/validate`；服务端通过后才
 * `POST /api/modes`。内置模式只读，只能另存副本；面板不编辑节点、边或图。
 *
 * @module @new-harness/client-ui-settings/modes-panel
 */

import { useEffect, useReducer } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  analyzeModeDraft,
  blankModeDraft,
  draftFromContract,
  parseModeDraft,
  serializeModeDraft,
} from '@new-harness/client-ui-core/mode-draft'
import {
  deleteMode,
  listModes,
  readMode,
  saveMode,
  validateMode,
} from '@new-harness/client-ui-core/harness-runtime'
import { ModeEditor } from './ModeEditor.tsx'
import {
  INITIAL_MODE_PANEL_STATE,
  canSaveModeDraft,
  modeDraftDirty,
  modePanelReducer,
  suggestCopyId,
} from './mode-view.ts'

/**
 * 设置页的模式面板。
 * @returns 模式列表与契约编辑器。
 */
export function ModesPanel() {
  const [state, dispatch] = useReducer(modePanelReducer, INITIAL_MODE_PANEL_STATE)
  const pushToast = useUIStore((entry) => entry.pushToast)

  /**
   * 打开一个模式：读详情并把文件原文解析成草稿。
   * @param id - 模式 id。
   */
  const open = async (id: string): Promise<void> => {
    dispatch({ type: 'selected', id })
    try {
      const detail = await readMode(id)
      let draft
      try {
        draft = parseModeDraft(detail.content)
      } catch (error) {
        // 服务端能读但前端解析不了，说明两边协议不一致：报出来，不静默兜底。
        throw new Error(
          `模式 ${id} 的文件无法解析：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      dispatch({ type: 'loaded', detail, draft })
    } catch (error) {
      dispatch({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * 读取列表并打开一个模式。
   * @param pick - 优先打开的 id；省略时保持当前选择或列表第一项。
   */
  const reload = async (pick?: string): Promise<void> => {
    try {
      const list = await listModes()
      dispatch({ type: 'listed', list })
      const id = pick ?? state.selectedId ?? list[0]?.id
      if (id !== undefined && list.some((entry) => entry.id === id)) await open(id)
    } catch (error) {
      dispatch({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
    }
  }

  useEffect(() => {
    void reload()
    // 只在面板首次挂载时读列表；后续刷新由保存/删除驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /**
   * 用当前草稿走本地检查；通过后返回全文，否则展示本地问题并返回 null。
   * @returns 可提交的模式文件全文；本地检查失败时为 null。
   */
  const contentForSubmit = (): string | null => {
    if (state.draft === undefined) return null
    const local = analyzeModeDraft(state.draft)
    if (!local.ok) {
      dispatch({ type: 'checked', issues: local.issues })
      pushToast('本地结构检查未通过，先修正字段错误。', 'warning')
      return null
    }
    return serializeModeDraft(state.draft)
  }

  /**
   * 本地检查后交给服务端校验。
   * @param announce - 通过时是否提示。
   * @returns 服务端是否通过。
   */
  const check = async (announce: boolean): Promise<boolean> => {
    const content = contentForSubmit()
    if (content === null || state.draft === undefined) return false
    dispatch({ type: 'busy', busy: true })
    const validation = await validateMode(state.draft.id, content)
    dispatch({ type: 'validated', validation })
    if (!validation.ok) {
      pushToast('服务端校验未通过。', 'error')
      return false
    }
    if (announce) pushToast('模式校验通过。', 'success')
    return true
  }

  /**
   * 保存：本地检查 → 服务端校验 → 写入。
   */
  const save = async (): Promise<void> => {
    if (state.draft === undefined || state.builtin) return
    const content = contentForSubmit()
    if (content === null) return
    const id = state.draft.id
    dispatch({ type: 'busy', busy: true })
    const validation = await validateMode(id, content)
    dispatch({ type: 'validated', validation })
    if (!validation.ok) {
      pushToast('服务端校验未通过，没有保存。', 'error')
      return
    }
    try {
      await saveMode(id, content)
      const detail = await readMode(id)
      let draft
      try {
        draft = parseModeDraft(detail.content)
      } catch {
        draft = draftFromContract(detail)
      }
      dispatch({ type: 'saved', detail, draft })
      void useUIStore.getState().refreshModes()
      pushToast('模式已保存', 'success')
    } catch (error) {
      dispatch({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
      pushToast('模式保存失败', 'error')
    }
  }

  /**
   * 删除当前自定义模式。
   */
  const remove = async (): Promise<void> => {
    if (state.selectedId === undefined || state.builtin) return
    const id = state.selectedId
    if (!window.confirm(`删除模式「${id}」？内置模式不受影响。`)) return
    dispatch({ type: 'busy', busy: true })
    try {
      await deleteMode(id)
      dispatch({ type: 'deleted', id })
      void useUIStore.getState().refreshModes()
      pushToast('模式已删除', 'info')
      await reload()
    } catch (error) {
      dispatch({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
      pushToast('模式删除失败', 'error')
    }
  }

  /**
   * 从当前草稿另存一份副本：只改 id，等用户保存时写入新文件。
   */
  const copy = (): void => {
    if (state.draft === undefined) return
    dispatch({
      type: 'copy',
      draft: { ...state.draft, id: suggestCopyId(state.draft.id, state.list) },
    })
    pushToast('已生成副本草稿；改好后保存为新模式。', 'info')
  }

  /**
   * 新建一个空白模式草稿。
   */
  const create = (): void => {
    dispatch({ type: 'new', draft: blankModeDraft() })
  }

  const selected = state.list.find((entry) => entry.id === state.selectedId)
  const dirty = modeDraftDirty(state)
  const saveBlocked = !canSaveModeDraft(state)

  return (
    <div className="settings-stack">
      <section className="settings-card">
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
          <div>
            <h3>模式</h3>
            <p className="form-hint" style={{ margin: '3px 0 0' }}>
              模式是能力组织契约：只声明需要哪些能力类型、按什么方式组织、默认受什么策略约束；
              不指定模型、工具或节点。内置模式只读，可另存副本。
            </p>
          </div>
          <button type="button" className="btn btn-sm" disabled={state.busy} onClick={create}>
            新建模式
          </button>
        </div>

        <div className="modes-layout">
          <div
            role="group"
            aria-label="模式列表"
            style={{ display: 'grid', gap: 4, alignContent: 'start', maxHeight: 520, overflowY: 'auto' }}
          >
            {state.list.length === 0 && <p className="form-hint">还没有读到模式列表。</p>}
            {state.list.map((entry) => (
              <button
                type="button"
                key={entry.id}
                className="menu-item"
                data-active={entry.id === state.selectedId}
                aria-label={`打开模式 ${entry.id}`}
                disabled={state.busy}
                onClick={() => void open(entry.id)}
                style={{
                  display: 'grid',
                  gap: 2,
                  textAlign: 'left',
                  border: '1px solid var(--line-soft)',
                  borderRadius: 7,
                  padding: '6px 8px',
                  background: entry.id === state.selectedId ? 'var(--bg-raised, transparent)' : 'transparent',
                }}
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <b className="mono" style={{ fontSize: 11.5 }}>{entry.id}</b>
                  {entry.builtin && (
                    <span className="chip mono" style={{ height: 15, padding: '0 4px', fontSize: 9 }}>内置</span>
                  )}
                </span>
                {entry.description !== undefined && (
                  <span style={{ fontSize: 10.5, color: 'var(--text-3)', lineHeight: 1.45 }}>
                    {entry.description}
                  </span>
                )}
              </button>
            ))}
          </div>

          <div style={{ display: 'grid', gap: 10, minWidth: 0 }}>
            {state.error !== undefined && (
              <div className="ext-note" role="alert" style={{ borderColor: 'var(--danger)' }}>
                <span>模式请求失败：{state.error}</span>
              </div>
            )}

            {state.draft === undefined ? (
              <div className="form-hint">
                {state.busy ? '正在读取模式…' : '从左侧选择一个模式，或新建一个。'}
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  <span className="chip mono">{state.draft.id === '' ? '未命名' : state.draft.id}</span>
                  {state.builtin && <span className="chip" data-tone="accent">内置只读</span>}
                  {state.creating && <span className="chip">新副本</span>}
                  {dirty && <span className="chip" data-tone="warning">有未保存改动</span>}
                  <span style={{ flex: 1 }} />
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={state.busy}
                    onClick={() => void check(true)}
                  >
                    校验
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={saveBlocked}
                    title={state.builtin ? '内置模式只读，另存副本后才能保存' : undefined}
                    onClick={() => void save()}
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={state.busy}
                    onClick={copy}
                  >
                    另存副本
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={state.busy || state.builtin || state.selectedId === undefined}
                    onClick={() => void remove()}
                  >
                    删除
                  </button>
                </div>

                <ModeEditor
                  draft={state.draft}
                  issues={state.issues}
                  disabled={state.busy || state.builtin}
                  idEditable={state.creating || state.selectedId === undefined}
                  onChange={(draft) => dispatch({ type: 'edited', draft })}
                />
              </>
            )}

            {selected !== undefined && state.draft === undefined && state.busy && (
              <p className="form-hint">正在读取 {selected.id}…</p>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
