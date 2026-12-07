/**
 * 设置 → 模式：列表 + 契约编辑器 + 校验/保存/删除/另存副本。
 *
 * 校验顺序是本地形状检查 → `POST /api/modes/validate`；服务端通过后才
 * `POST /api/modes`。内置模式只读，只能另存副本；面板只编辑能力需求、组织方式、
 * 策略与提示词，不描述执行结构。
 *
 * @module @new-harness/client-ui-settings/modes-panel
 */

import { useEffect, useReducer } from 'react'
import { useUIStore } from '@new-harness/client-ui-core/store'
import {
  analyzeModeDraft,
  blankModeDraft,
  draftFromContract,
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
   * 打开一个模式：读详情，用服务端返回的模式本体建草稿。
   *
   * `detail.content` 只作为“是否有未保存改动”的基线；解析文件文本的协议归服务端，
   * 客户端不复制一份。
   * @param id - 模式 id。
   */
  const open = async (id: string): Promise<void> => {
    dispatch({ type: 'selected', id })
    try {
      const detail = await readMode(id)
      dispatch({ type: 'loaded', detail, draft: draftFromContract(detail) })
    } catch (error) {
      dispatch({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
    }
  }

  /**
   * 读取列表并打开一个模式。
   * @param pick - 优先打开的 id；省略时保持当前选择，当前选择已不存在则打开列表第一项。
   */
  const reload = async (pick?: string): Promise<void> => {
    try {
      const list = await listModes()
      dispatch({ type: 'listed', list })
      // 删除或换设备后旧选择可能已不在列表里：此时回到第一项，而不是停在空白面板。
      const preferred = pick ?? state.selectedId
      const id = preferred !== undefined && list.some((entry) => entry.id === preferred)
        ? preferred
        : list[0]?.id
      if (id !== undefined) await open(id)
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
   * 用当前草稿走本地形状检查；通过后返回全文，否则展示本地问题并返回 null。
   * 跨字段语义不在这里判：交给 `/api/modes/validate`。
   * @returns 可提交的模式文件全文；本地形状检查失败时为 null。
   */
  const contentForSubmit = (): string | null => {
    if (state.draft === undefined) return null
    const local = analyzeModeDraft(state.draft)
    if (!local.ok) {
      dispatch({ type: 'checked', issues: local.issues })
      pushToast('本地形状检查未通过，先修正字段格式。', 'warning')
      return null
    }
    return serializeModeDraft(state.draft)
  }

  /**
   * 本地形状检查后交给服务端校验。
   * @param announce - 通过时是否提示。
   * @returns 服务端是否通过。
   */
  const check = async (announce: boolean): Promise<boolean> => {
    const content = contentForSubmit()
    if (content === null || state.draft === undefined) return false
    dispatch({ type: 'busy', busy: true })
    const validation = await validateMode(state.draft.id, content)
    dispatch({ type: 'validated', validation })
    if (validation.unavailable === true) {
      pushToast('无法连接模式校验服务。', 'error')
      return false
    }
    if (!validation.ok) {
      pushToast('服务端校验未通过。', 'error')
      return false
    }
    if (announce) pushToast('模式校验通过。', 'success')
    return true
  }

  /**
   * 保存：本地形状检查 → 服务端校验 → 写入。
   *
   * 保存请求进行中保持 busy，避免重复提交；写入成功后重新读取是刷新基线用的，
   * 它失败不能倒过来说“保存失败”。
   */
  const save = async (): Promise<void> => {
    if (state.draft === undefined || state.builtin) return
    const content = contentForSubmit()
    if (content === null) return
    const draft = state.draft
    const id = draft.id
    dispatch({ type: 'busy', busy: true })
    const validation = await validateMode(id, content)
    dispatch({ type: 'validated', validation })
    if (validation.unavailable === true) {
      pushToast('无法连接模式校验服务，没有保存。', 'error')
      return
    }
    if (!validation.ok) {
      pushToast('服务端校验未通过，没有保存。', 'error')
      return
    }
    dispatch({ type: 'busy', busy: true })
    try {
      await saveMode(id, content)
    } catch (error) {
      dispatch({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
      pushToast('模式保存失败', 'error')
      return
    }
    void useUIStore.getState().refreshModes()
    try {
      const detail = await readMode(id)
      dispatch({ type: 'saved', detail, draft: draftFromContract(detail) })
      pushToast('模式已保存', 'success')
    } catch (error) {
      // 文件已经落盘：用“已保存但重读失败”呈现，面板保持可继续编辑，
      // 下一次重新打开会以服务端内容为准。
      dispatch({
        type: 'saved-unread',
        id,
        ...(draft.description.trim() === '' ? {} : { description: draft.description }),
        draft,
      })
      pushToast(
        `模式已保存，但重新读取失败：${error instanceof Error ? error.message : String(error)}`,
        'warning',
      )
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
  // 新建/副本的 id 撞上现有模式：会话文件允许同名覆盖，但保存前必须让人看见。
  const duplicateId = state.creating && state.draft !== undefined
    && state.draft.id.trim() !== ''
    && state.list.some((entry) => entry.id === state.draft?.id)

  return (
    <div className="settings-stack" aria-busy={state.busy}>
      <section className="settings-card">
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10 }}>
          <div>
            <h3>模式</h3>
            <p className="form-hint" style={{ margin: '3px 0 0' }}>
              模式是能力组织契约：只声明需要哪些能力类型、按什么方式组织、默认受什么策略约束；
              不指定具体模型或工具。内置模式只读，可另存副本。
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
            {state.list.length === 0 && (
              <p className="form-hint" role="status">
                {state.error === undefined ? '服务端没有返回任何模式。' : '模式列表读取失败。'}
              </p>
            )}
            {state.list.map((entry) => (
              <button
                type="button"
                key={entry.id}
                className="menu-item"
                data-active={entry.id === state.selectedId}
                aria-label={`打开模式 ${entry.id}`}
                aria-current={entry.id === state.selectedId ? 'true' : undefined}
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
              <div className="form-hint" role="status">
                {state.busy ? '正在读取模式…' : '从左侧选择一个模式，或新建一个。'}
              </div>
            ) : (
              <>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                  <span className="chip mono">{state.draft.id === '' ? '未命名' : state.draft.id}</span>
                  {state.builtin && <span className="chip" data-tone="accent">内置只读</span>}
                  {state.creating && <span className="chip">新副本</span>}
                  {dirty && <span className="chip" data-tone="warning">有未保存改动</span>}
                  {state.busy && <span className="form-hint" role="status">正在处理…</span>}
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

                {duplicateId && (
                  <p className="form-hint" role="status" style={{ color: 'var(--warning)', margin: 0 }}>
                    id 与现有模式「{state.draft.id}」重复：保存会覆盖该模式的文件；
                    覆盖内置模式后它会变成自定义模式。请先确认这是你要的结果。
                  </p>
                )}

                <ModeEditor
                  draft={state.draft}
                  issues={state.issues}
                  disabled={state.busy || state.builtin}
                  idEditable={state.creating || state.selectedId === undefined}
                  idDuplicate={duplicateId}
                  onChange={(draft) => dispatch({ type: 'edited', draft })}
                />
              </>
            )}

            {selected !== undefined && state.draft === undefined && state.busy && (
              <p className="form-hint" role="status">正在读取 {selected.id}…</p>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
