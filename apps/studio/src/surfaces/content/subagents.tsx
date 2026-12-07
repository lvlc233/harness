import { useCallback, useMemo, useState } from 'react'
import { listSubagents, stopSubagent, type SubagentSummary } from '@new-harness/client-ui-core/harness-runtime'
import { Icon } from '../../ui/icons'
import type { SurfaceRenderProps } from '../../runtime/surfaces'
import { Action, Chip, Empty, Failure, Loading, Section, errorText, usePoll } from './shared'

/** 树里的一个节点。 */
interface Node {
  readonly row: SubagentSummary
  readonly children: readonly Node[]
}

/** 建树结果：根、孤儿与成环节点。 */
interface Forest {
  /** 能追到根的节点。 */
  readonly roots: readonly Node[]
  /** 父级不在列表里的节点。 */
  readonly orphans: readonly SubagentSummary[]
  /** 互相指成环、从根走不到的节点。 */
  readonly cycles: readonly SubagentSummary[]
}

/**
 * 按 `parentId` 把服务端返回的活跃子代理行连成树。
 *
 * 不做推断：父级不在列表里的行单独列为孤儿；互相指成环的行单独列出，不硬接进
 * 树里。`depth` 用服务端报告的值，不按树层数反推。
 * @param rows - 服务端行。
 * @returns 树与两类异常行。
 */
function buildForest(rows: readonly SubagentSummary[]): Forest {
  const byId = new Map(rows.map((row) => [row.childId, row]))
  const parentOf = new Map<string, string>()
  const orphans: SubagentSummary[] = []
  for (const row of rows) {
    if (row.parentId === '' || row.parentId === row.childId) {
      parentOf.set(row.childId, '')
      continue
    }
    if (!byId.has(row.parentId)) {
      orphans.push(row)
      continue
    }
    parentOf.set(row.childId, row.parentId)
  }

  const childrenOf = new Map<string, SubagentSummary[]>()
  for (const row of rows) {
    const parent = parentOf.get(row.childId)
    if (parent === undefined || parent === '') continue
    const list = childrenOf.get(parent) ?? []
    list.push(row)
    childrenOf.set(parent, list)
  }

  const build = (row: SubagentSummary, seen: ReadonlySet<string>): Node => {
    const nextSeen = new Set(seen)
    nextSeen.add(row.childId)
    const children = (childrenOf.get(row.childId) ?? [])
      .filter((child) => !nextSeen.has(child.childId))
      .map((child) => build(child, nextSeen))
    return { row, children }
  }

  const roots: Node[] = []
  const visited = new Set<string>()
  const collect = (node: Node): void => {
    visited.add(node.row.childId)
    for (const child of node.children) collect(child)
  }
  for (const row of rows) {
    const parent = parentOf.get(row.childId)
    if (parent !== '') continue
    const node = build(row, new Set())
    roots.push(node)
    collect(node)
  }
  const cycles = rows.filter((row) => parentOf.get(row.childId) !== undefined && !visited.has(row.childId))
  return { roots, orphans, cycles }
}

/**
 * 子代理表面：当前 harness 里活跃的子代理树与停止动作。
 *
 * `GET /api/subagents` 只列当前 harness 的实时激活项；已结束的、别的进程的不会
 * 出现。树只按服务端给的 parentId 连接，孤儿与成环行单独列出。
 */
export function SubagentsSurface(_props: SurfaceRenderProps) {
  const [rows, setRows] = useState<readonly SubagentSummary[]>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState<string>()
  const [rowError, setRowError] = useState<Record<string, string | undefined>>({})

  const load = useCallback(async (): Promise<void> => {
    try {
      const next = await listSubagents()
      setRows(next)
      setError(undefined)
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setLoading(false)
    }
  }, [])

  usePoll(load, 3000)

  const forest = useMemo(() => buildForest(rows ?? []), [rows])

  const stop = async (row: SubagentSummary): Promise<void> => {
    setBusy(row.childId)
    setRowError((previous) => ({ ...previous, [row.childId]: undefined }))
    try {
      const stopped = await stopSubagent(row.childId)
      if (!stopped) {
        setRowError((previous) => ({ ...previous, [row.childId]: '服务端没有报告这个子代理已停止。' }))
      }
      await load()
    } catch (failure) {
      setRowError((previous) => ({ ...previous, [row.childId]: errorText(failure) }))
    } finally {
      setBusy(undefined)
    }
  }

  const agentRow = (row: SubagentSummary, level: number) => (
    <div className="sf-row sf-subagent" key={row.childId} style={{ paddingLeft: `${8 + level * 16}px` }}>
      <Icon name="subagents" size={15} />
      <span className="sf-row-body">
        <span className="sf-row-title">{row.name}</span>
        <span className="sf-row-meta">
          <Chip>depth {row.depth}</Chip>
          <span className="sf-meta-text sf-mono">{row.childId}</span>
          {row.parentId === '' ? null : <span className="sf-meta-text sf-mono">← {row.parentId}</span>}
        </span>
        {rowError[row.childId] === undefined ? null : (
          <span className="sf-row-error" role="alert">{rowError[row.childId]}</span>
        )}
      </span>
      <Action
        icon="stop"
        tone="danger"
        label={`停止 ${row.name}`}
        busy={busy === row.childId}
        onClick={() => void stop(row)}
      />
    </div>
  )

  const nodeRows = (node: Node, level: number): React.ReactNode[] => [
    agentRow(node.row, level),
    ...node.children.flatMap((child) => nodeRows(child, level + 1)),
  ]

  const total = rows?.length ?? 0

  return (
    <div className="sf-root">
      <Section
        title="活跃子代理"
        hint={rows === undefined ? undefined : `${total} 个`}
        actions={<Action icon="refresh" label="刷新子代理" busy={loading && rows === undefined} onClick={() => void load()} />}
      >
        {error === undefined ? null : <Failure message={error} onRetry={() => void load()} />}
        {loading && rows === undefined ? (
          <Loading rows={3} label="正在读取子代理" />
        ) : rows === undefined ? null : total === 0 ? (
          <Empty
            icon="subagents"
            title="当前 harness 没有活跃的子代理"
            detail="这里只列出正在运行的子代理；已结束的、其它进程的都不会出现。"
          />
        ) : (
          <>
            <div className="sf-card">
              {forest.roots.flatMap((node) => nodeRows(node, 0))}
            </div>
            {forest.orphans.length > 0 ? (
              <>
                <h4 className="sf-subhead">父级不在列表里</h4>
                <p className="sf-note">这些行的 parentId 指向一个没有出现在当前列表里的 agent；不连进树里。</p>
                <div className="sf-card">
                  {forest.orphans.map((row) => agentRow(row, 0))}
                </div>
              </>
            ) : null}
            {forest.cycles.length > 0 ? (
              <>
                <h4 className="sf-subhead">父级关系成环</h4>
                <p className="sf-note">这些行互相指为父级，从任何根都走不到；按原样列出，不强行接进树。</p>
                <div className="sf-card">
                  {forest.cycles.map((row) => agentRow(row, 0))}
                </div>
              </>
            ) : null}
          </>
        )}
      </Section>
      <p className="sf-footnote">
        每 3 秒轮询一次；离开这个表面后停止。停止只对当前进程里的活跃子代理有效。
      </p>
    </div>
  )
}
