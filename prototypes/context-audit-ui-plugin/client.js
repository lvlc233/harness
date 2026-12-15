/**
 * 上下文审计的 Studio 表面：overlay 纸页主视图，读宿主通用 record view
 * `/api/record-views/context-audit`，不读文件、不算缓存。打开的是当前会话（或
 * 从会话列表里挑一个历史会话）的只读视图；固定卡与对比只属于这个表面。
 */

const COLORS = {
  system: '#2c5bd8',
  tools: '#7d6bb5',
  conversation: '#c08a45',
  files: '#3f8c70',
  images: '#b35f73',
}
const LABELS = {
  system: '系统提示',
  tools: '工具声明',
  conversation: '对话与工具结果',
  files: '文件占位',
  images: '图片',
}
const FEATURES = {
  system: '固定 · 每次请求都带',
  tools: '固定 · 随装配声明',
  conversation: '流动 · 随工作生长',
  files: '文件引用换成占位文本',
  images: '按预算内联',
}
const STEP_LABELS = { system: '系统提示变', tools: '工具切换', compaction: '压缩改写', cold: '冷启动', none: '续接' }
const KIND_LABELS = { system: '系统块', tools: '工具切换', compaction: '压缩改写', cold: '冷启动' }
const HEAT = { stable: '#d9e4f5', changed: '#ecd9bd', absent: '#efede7', compaction: '#e7c2bc' }

const fmtInt = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '—')
const fmtTok = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
  if (value >= 1e6) return (value / 1e6).toFixed(2) + 'M'
  if (value >= 1e4) return (value / 1e3).toFixed(1) + 'k'
  if (value >= 1000) return (value / 1e3).toFixed(2) + 'k'
  return String(Math.round(value))
}
const fmtPct = (value, digits = 0) => (typeof value === 'number' && Number.isFinite(value) ? (value * 100).toFixed(digits) + '%' : '—')
const fmtPp = (value) => (typeof value === 'number' && Number.isFinite(value) ? (value >= 0 ? '+' : '') + (value * 100).toFixed(1) + 'pp' : '—')
const fmtMs = (value) => (typeof value === 'number' && Number.isFinite(value) ? (value < 1000 ? Math.round(value) + 'ms' : (value / 1000).toFixed(1) + 's') : '—')
const diffText = (changed) => {
  if (!changed) return ''
  const parts = []
  if (changed.added && changed.added.length) parts.push('+' + changed.added.join(', +'))
  if (changed.removed && changed.removed.length) parts.push('−' + changed.removed.join(', −'))
  if (changed.changed && changed.changed.length) parts.push('~' + changed.changed.join(', ~'))
  return parts.join(' · ')
}

export default function apply(api) {
  const { React, h } = api
  const { useCallback, useEffect, useMemo, useRef, useState } = React

  function EmptyArt() {
    return h('svg', { className: 'ca-empty-art', viewBox: '0 0 64 64', fill: 'none', 'aria-hidden': true },
      h('path', { d: 'M12 46V22M24 46V12M36 46V28M48 46V18', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', opacity: 0.45 }),
      h('path', { d: 'M8 50h48', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', opacity: 0.3 }))
  }

  function RiverChart({ audit, selected, onSelect }) {
    const steps = audit.steps
    const max = steps.reduce((top, step) => Math.max(top, step.total), 1)
    return h('div', { className: 'ca-river-block' },
      h('div', { className: 'ca-section-head' },
        h('span', { className: 'ca-section-title' }, '上下文河流'),
        h('span', { className: 'ca-hint' }, '每根柱一步 · 点击柱看构成')),
      h('div', { className: 'ca-river' },
        steps.map((step) => h('button', {
          key: step.id,
          type: 'button',
          className: 'ca-bar' + (step.id === selected ? ' is-selected' : ''),
          style: { height: (step.total / max * 100).toFixed(2) + '%' },
          title: '第 ' + step.turn + ' 轮第 ' + step.step + ' 步 · ' + fmtTok(step.total) + ' tok · 缓存可续 ' + fmtPct(step.cache.reuseRatio),
          onClick: () => onSelect(step.id),
        }, step.composition.map((part) => (part.tokens > 0
          ? h('i', { key: part.key, style: { height: (part.tokens / step.total * 100).toFixed(2) + '%', background: COLORS[part.key] } })
          : null)))),
      ),
      h('div', { className: 'ca-legend' },
        Object.keys(LABELS).map((key) => h('span', { key, className: 'ca-legend-item' },
          h('i', { style: { background: COLORS[key] } }), LABELS[key]))))
  }

  function Verdict({ audit }) {
    const s = audit.summary
    const cache = audit.cache
    const culprit = cache.culprits && cache.culprits[0]
    const unused = audit.unusedTools
    const dynamic = audit.dynamicSections || []
    const rows = [
      {
        label: '贵在哪',
        main: '固定开销占输入估算 ' + fmtPct(s.avgFixedShare) + '：系统提示与工具声明每步都在。',
        more: unused && unused.count > 0 ? '其中 ' + unused.count + ' 个工具整段会话从没调用，累计声明税 ' + fmtTok(unused.wastedTokens) + ' tok。' : '',
      },
      {
        label: '坏在哪',
        main: '缓存前缀在 ' + cache.breakSteps + ' / ' + s.steps + ' 步被切断' + (culprit ? '，第一大主因是 ' + culprit.name + '（' + culprit.steps + ' 步）' : '') + '。',
        more: '压缩又在 ' + cache.stepsWithReason.compaction + ' 步叠加改写；结构估算的可续前缀是 ' + fmtPct(cache.reuseRatio) + '。',
      },
      {
        label: '先改哪',
        main: '把每步都变的 system 块挪出固定前缀' + (dynamic.length > 0 ? '（当前是 ' + dynamic.join('、') + '）' : '') + '。',
        more: unused && unused.count > 0 ? '再裁掉从未调用的 ' + unused.count + ' 个工具，每步少带约 ' + fmtTok(unused.perStepTokens) + ' tok 声明税（估算）。' : '',
      },
    ]
    return h('div', { className: 'ca-verdict' },
      rows.map((row) => h('div', { className: 'ca-verdict-row', key: row.label },
        h('span', { className: 'ca-verdict-label' }, row.label),
        h('div', { className: 'ca-verdict-text' },
          h('p', null, row.main),
          row.more ? h('p', { className: 'ca-verdict-more' }, row.more) : null))))
  }

  function Overview({ audit, selected, onSelect }) {
    const s = audit.summary
    return h(React.Fragment, null,
      h(Verdict, { audit }),
      h('div', { className: 'ca-metrics' },
        [
          { label: '累计输入（回执）', value: fmtTok(s.inputTokens), note: 'tok' },
          { label: '累计输出（回执）', value: fmtTok(s.outputTokens), note: 'tok' },
          { label: '固定开销占比', value: fmtPct(s.avgFixedShare), note: '估算' },
          { label: '压缩', value: String(s.compactions), note: '次' },
        ].map((item) => h('div', { className: 'ca-metric', key: item.label },
          h('span', { className: 'ca-metric-label' }, item.label),
          h('span', { className: 'ca-metric-value' }, item.value, h('small', null, item.note))))),
      h(RiverChart, { audit, selected, onSelect }),
      h('p', { className: 'ca-footnote' }, '构成来自 request/header 的估算分项与 request/snapshot 的分块；缓存为相邻请求的结构估算，不是供应商回执。'))
  }

  function StepMeta({ audit, step, onSelect, pinned, onTogglePin }) {
    const steps = audit.steps
    const index = steps.findIndex((item) => item.id === step.id)
    const go = (delta) => {
      const next = steps[index + delta]
      if (next) onSelect(next.id)
    }
    return h('div', { className: 'ca-step-nav' },
      h('button', { type: 'button', className: 'ca-step-btn', onClick: () => go(-1), disabled: index <= 0, 'aria-label': '上一步' }, '‹'),
      h('div', { className: 'ca-step-title-wrap' },
        h('span', { className: 'ca-step-title' }, '第 ' + step.turn + ' 轮 · 第 ' + step.step + ' 步'),
        h('span', { className: 'ca-step-sub' }, step.model + ' · 第 ' + (index + 1) + ' / ' + steps.length + ' 步（会话内）')),
      h('button', { type: 'button', className: 'ca-step-btn', onClick: () => go(1), disabled: index >= steps.length - 1, 'aria-label': '下一步' }, '›'),
      h('button', {
        type: 'button',
        className: 'ca-pin-toggle' + (pinned ? ' is-pinned' : ''),
        onClick: onTogglePin,
        title: pinned ? '取消固定这一步' : '固定这一步，之后可与另一张卡对比',
        'aria-pressed': pinned,
      }, pinned ? '已固定' : '固定'),
      h('input', {
        type: 'range', className: 'ca-step-range', min: 0, max: Math.max(0, steps.length - 1), value: Math.max(0, index),
        'aria-label': '选择步骤', onChange: (event) => {
          const next = steps[Number(event.target.value)]
          if (next) onSelect(next.id)
        },
      }))
  }

  function PinCompare({ audit, pinnedIds, compareIds, onToggleCompare, onRemovePin, onClearPins }) {
    const stepsById = new Map(audit.steps.map((step) => [step.id, step]))
    const pinnedSteps = pinnedIds.map((id) => stepsById.get(id)).filter(Boolean)
    if (pinnedSteps.length === 0) {
      return h('p', { className: 'ca-pin-empty' }, '把关心的步骤点上「固定」，就能同时留在这里；选两张看差异。')
    }
    const compareSteps = compareIds.map((id) => stepsById.get(id)).filter(Boolean).slice(0, 2)
    const labels = Object.keys(LABELS)
    const compareBlock = compareSteps.length === 2 ? (() => {
      const [a, b] = compareSteps
      const partOf = (step, key) => step.composition.find((part) => part.key === key)?.tokens || 0
      const rows = labels.map((key) => {
        const before = partOf(a, key)
        const after = partOf(b, key)
        const delta = after - before
        const shareBefore = a.total > 0 ? before / a.total : 0
        const shareAfter = b.total > 0 ? after / b.total : 0
        return { key, before, after, delta, shareDelta: shareAfter - shareBefore }
      })
      const biggest = rows.slice().sort((left, right) => Math.abs(right.delta) - Math.abs(left.delta))[0]
      const reuseBefore = a.cache.reuseRatio || 0
      const reuseAfter = b.cache.reuseRatio || 0
      return h('div', { className: 'ca-compare' },
        h('div', { className: 'ca-compare-head' },
          h('span', { className: 'ca-section-title' }, '对比 · ' + a.id + ' → ' + b.id),
          h('button', { type: 'button', className: 'ca-btn', onClick: () => onToggleCompare(a.id) }, '收起对比')),
        h('div', { className: 'ca-compare-bars' },
          [['A', a], ['B', b]].map(([label, step]) => h('div', { className: 'ca-compare-bar-row', key: label },
            h('span', { className: 'ca-compare-tag' }, label + ' · 第 ' + step.turn + ' 轮第 ' + step.step + ' 步'),
            h('div', { className: 'ca-stack' }, step.composition.map((part) => (part.tokens > 0
              ? h('span', { key: part.key, style: { width: (part.tokens / (step.total || 1) * 100).toFixed(3) + '%', background: COLORS[part.key] } })
              : null))),
            h('span', { className: 'ca-compare-total' }, fmtInt(step.total) + ' tok')))),
        h('div', { className: 'ca-delta-table' },
          h('div', { className: 'ca-delta-row ca-delta-head' },
            h('span', null, '块'), h('span', null, 'A'), h('span', null, 'B'), h('span', null, 'Δ tok'), h('span', null, 'Δ 占比')),
          rows.map((row) => h('div', { className: 'ca-delta-row', key: row.key },
            h('span', null, h('i', { className: 'ca-dot', style: { background: COLORS[row.key], marginRight: '5px' } }), LABELS[row.key]),
            h('span', { className: 'ca-mono' }, fmtInt(row.before)),
            h('span', { className: 'ca-mono' }, fmtInt(row.after)),
            h('span', { className: 'ca-mono' }, (row.delta >= 0 ? '+' : '') + fmtInt(row.delta)),
            h('span', { className: 'ca-mono' }, fmtPp(row.shareDelta))))),
        h('p', { className: 'ca-compare-note' }, '最大变化：' + LABELS[biggest.key] + ' ' + (biggest.delta >= 0 ? '+' : '') + fmtInt(biggest.delta) +
          ' tok。可续前缀 ' + fmtPct(reuseBefore) + ' → ' + fmtPct(reuseAfter) + '（' + fmtPp(reuseAfter - reuseBefore) + '）；' +
          'A 断因 ' + (STEP_LABELS[a.cache.primary] || a.cache.primary) + '，B 断因 ' + (STEP_LABELS[b.cache.primary] || b.cache.primary) + '。'),
        h('p', { className: 'ca-compare-note' }, '结构估算，用于判断哪一层在变胖、缓存有没有变差；百分比为两块占各自步骤估算输入的份额差。')
      )
    })() : null

    return h('div', { className: 'ca-pins' },
      h('div', { className: 'ca-pins-head' },
        h('span', { className: 'ca-section-title' }, '固定的步骤 · ' + pinnedSteps.length),
        h('span', { className: 'ca-hint' }, '选两张对比' + (pinnedSteps.length > 2 ? ' · 再点一张替换较早的' : '')),
        h('button', { type: 'button', className: 'ca-btn', onClick: onClearPins }, '清空')),
      h('div', { className: 'ca-pin-grid' },
        pinnedSteps.map((step) => {
          const active = compareIds.includes(step.id)
          return h('div', { className: 'ca-pin-card' + (active ? ' is-selected' : ''), key: step.id },
            h('button', { type: 'button', className: 'ca-pin-main', onClick: () => onToggleCompare(step.id), 'aria-pressed': active,
              title: '选中与另一张固定卡对比' },
              h('span', { className: 'ca-pin-title' }, '第 ' + step.turn + ' 轮第 ' + step.step + ' 步'),
              h('span', { className: 'ca-stack ca-pin-stack' }, step.composition.map((part) => (part.tokens > 0
                ? h('span', { key: part.key, style: { width: (part.tokens / (step.total || 1) * 100).toFixed(3) + '%', background: COLORS[part.key] } })
                : null))),
              h('span', { className: 'ca-pin-meta' }, fmtTok(step.total) + ' tok · 可续 ' + fmtPct(step.cache.reuseRatio))),
            h('button', { type: 'button', className: 'ca-pin-remove', onClick: () => onRemovePin(step.id), 'aria-label': '取消固定 ' + step.id, title: '取消固定' }, '×'))
        })),
      compareBlock)
  }

  function BlockStructure({ step, blockKey }) {
    const cache = step.cache || {}
    const changedSections = cache.changedSections || { added: [], removed: [], changed: [] }
    const changedNames = new Set([...changedSections.added, ...changedSections.changed])

    if (blockKey === 'system') {
      const sections = step.sections.slice().sort((a, b) => b.tokens - a.tokens)
      return h('div', { className: 'ca-block-detail-inner' },
        h('div', { className: 'ca-block-detail-head' },
          h('span', null, '系统提示内部 · ' + sections.length + ' 个块'),
          h('span', { className: 'ca-hint' }, '按 token 排序')),
        sections.map((section) => h('div', { className: 'ca-section-row' + (changedNames.has(section.name) ? ' is-changed' : ''), key: section.name },
          h('span', { className: 'ca-section-name', title: section.name }, section.name + (changedNames.has(section.name) ? ' ✎' : '')),
          h('span', { className: 'ca-section-tokens' }, fmtInt(section.tokens) + ' tok · ' + fmtPct(section.share)))),
        changedNames.size > 0
          ? h('p', { className: 'ca-footnote' }, '✎ = 与上一步相比变了；变了的位置之后，系统前缀不再可续。')
          : null)
    }

    if (blockKey === 'tools') {
      const schemas = step.schemas.slice().sort((a, b) => b.tokens - a.tokens).slice(0, 12)
      const called = new Set(step.toolNames || [])
      return h('div', { className: 'ca-block-detail-inner' },
        h('div', { className: 'ca-block-detail-head' },
          h('span', null, '工具声明 · ' + step.schemas.length + ' 个 schema'),
          h('span', { className: 'ca-hint' }, '本步调用 ' + (step.toolNames || []).length + ' 个')),
        schemas.map((schema) => h('div', { className: 'ca-section-row', key: schema.name },
          h('span', { className: 'ca-section-name', title: schema.name }, schema.name),
          h('span', { className: 'ca-section-tokens' }, fmtInt(schema.tokens) + ' tok · ' + (called.has(schema.name) ? '本步调用' : '未调用')))),
        step.schemas.length > schemas.length
          ? h('p', { className: 'ca-footnote' }, '只列 token 最多的 ' + schemas.length + ' 个；共 ' + step.schemas.length + ' 个 schema。')
          : null,
        h('p', { className: 'ca-footnote' }, 'schema 是每一步都随请求发送的固定税，不是这一轮实际用掉的内容。'))
    }

    if (blockKey === 'conversation') {
      const total = step.composition.find((part) => part.key === 'conversation')?.tokens || 0
      const currentToolOutput = step.toolOutputTokens || 0
      const history = Math.max(0, total - currentToolOutput)
      return h('div', { className: 'ca-block-detail-inner' },
        h('div', { className: 'ca-block-detail-head' },
          h('span', null, '对话与工具结果'),
          h('span', { className: 'ca-hint' }, '本步调用 ' + (step.toolCalls || 0) + ' 次工具')),
        h('div', { className: 'ca-section-row' },
          h('span', { className: 'ca-section-name' }, '消息历史与更早的工具结果'),
          h('span', { className: 'ca-section-tokens' }, fmtInt(history) + ' tok · ' + fmtPct(history / (step.total || 1)))),
        h('div', { className: 'ca-section-row' },
          h('span', { className: 'ca-section-name' }, '本步新增工具结果'),
          h('span', { className: 'ca-section-tokens' }, fmtInt(currentToolOutput) + ' tok')),
        (step.toolNames || []).length > 0
          ? h('p', { className: 'ca-footnote' }, '本步工具：' + step.toolNames.join('、'))
          : h('p', { className: 'ca-footnote' }, '本步没有工具调用。'),
        h('p', { className: 'ca-footnote' }, '逐条消息结构由 record 派生，审计投影不重复保存正文；这里给出的是估算用量。'))
    }

    return h('div', { className: 'ca-block-detail-inner' },
      h('p', { className: 'ca-footnote' }, LABELS[blockKey] + '只以占位文本计入请求估算；当前记录没有保存文件路径列表或图片清单。'))
  }

  function Composition({ step, expandedBlock, onToggleBlock }) {
    const total = step.total || 1
    const receipt = step.cacheReceipt
    const diff = step.inputTokens != null && step.total > 0 ? (step.inputTokens - step.total) / step.total : null
    const cache = step.cache || {}
    const reasons = (cache.reasons || []).filter((reason) => reason !== 'none')
    const cachePrimary = cache.primary || 'none'
    const changedSections = cache.changedSections || { added: [], removed: [], changed: [] }
    const changedTools = cache.changedTools || { added: [], removed: [], changed: [] }
    const changedSectionNames = [...changedSections.added, ...changedSections.changed, ...changedSections.removed]

    return h(React.Fragment, null,
      h('div', { className: 'ca-section-head' },
        h('span', { className: 'ca-section-title' }, '这一步的输入构成'),
        h('span', { className: 'ca-hint' }, '点一行看结构 · 估算 ' + fmtInt(step.total) + ' tok')),
      h('div', { className: 'ca-stack' },
        step.composition.map((part) => (part.tokens > 0
          ? h('span', { key: part.key, style: { width: (part.tokens / total * 100).toFixed(3) + '%', background: COLORS[part.key] }, title: LABELS[part.key] + ' ' + fmtInt(part.tokens) })
          : null))),
      h('div', { className: 'ca-comp-list' },
        step.composition.map((part) => {
          const open = expandedBlock === part.key
          return h(React.Fragment, { key: part.key },
            h('button', {
              type: 'button',
              className: 'ca-comp-row' + (open ? ' is-open' : ''),
              'aria-expanded': open,
              onClick: () => onToggleBlock(part.key),
            },
              h('i', { className: 'ca-dot', style: { background: COLORS[part.key] } }),
              h('span', { className: 'ca-comp-name' }, LABELS[part.key]),
              h('span', { className: 'ca-comp-feature' }, FEATURES[part.key]),
              h('span', { className: 'ca-comp-tokens' }, fmtInt(part.tokens)),
              h('span', { className: 'ca-comp-share' }, fmtPct(part.tokens / total, 1)),
              h('span', { className: 'ca-comp-caret', 'aria-hidden': true }, open ? '▾' : '›')),
            open ? h('div', { className: 'ca-block-detail' }, h(BlockStructure, { step, blockKey: part.key })) : null)
        })),

      h('div', { className: 'ca-cache-step' },
        h('div', { className: 'ca-section-head' },
          h('span', { className: 'ca-section-title' }, '缓存结构'),
          h('span', { className: 'ca-hint' }, STEP_LABELS[cachePrimary] || cachePrimary)),
        h('div', { className: 'ca-reuse-bar' },
          h('span', { style: { width: ((cache.reuseRatio || 0) * 100).toFixed(2) + '%', background: '#3f8c70' } }),
          h('span', { style: { width: (100 - (cache.reuseRatio || 0) * 100).toFixed(2) + '%', background: '#e2dfd8' } })),
        h('div', { className: 'ca-reuse-line' },
          h('span', null, '可续前缀 ', h('b', null, fmtInt(cache.reuseTokens || 0)), ' tok · ' + fmtPct(cache.reuseRatio, 1)),
          h('span', null, '需重算 ', h('b', null, fmtInt(cache.recomputeTokens || 0)), ' tok')),
        reasons.length > 0
          ? h('p', { className: 'ca-cache-reason' }, '断因：' + reasons.map((reason) => STEP_LABELS[reason] || reason).join(' + ') +
            (cache.culprit ? ' · 首个断点块：' + cache.culprit : ''))
          : h('p', { className: 'ca-cache-reason' }, '与上一步结构相同，前缀可以续上。'),
        changedSectionNames.length > 0 || diffText(changedTools)
          ? h('p', { className: 'ca-cache-reason' }, [
              changedSectionNames.length > 0 ? '变化块：' + changedSectionNames.join('、') : '',
              diffText(changedTools) ? ' 工具：' + diffText(changedTools) : '',
            ].join('').trim())
          : null),

      h('div', { className: 'ca-mini-grid' },
        [
          { label: '回执输入', value: step.inputTokens == null ? '—' : fmtInt(step.inputTokens), note: 'tok' },
          { label: '估算偏差', value: diff == null ? '—' : (diff >= 0 ? '+' : '') + fmtPct(diff, 1), note: '' },
          { label: '回执输出', value: step.outputTokens == null ? '—' : fmtInt(step.outputTokens), note: 'tok' },
          { label: '模型耗时', value: fmtMs(step.durationMs), note: '' },
          { label: '工具调用', value: String(step.toolCalls || 0), note: '次' },
          { label: '缓存回执', value: receipt && receipt.received ? fmtPct(receipt.hitRate, 1) : '—', note: receipt && receipt.received ? '真实' : '未采集' },
        ].map((item) => h('div', { className: 'ca-mini', key: item.label },
          h('span', { className: 'ca-mini-label' }, item.label),
          h('span', { className: 'ca-mini-value' }, item.value, item.note ? h('small', null, item.note) : null)))))
  }

  function Heatmap({ audit, onSelect }) {
    const steps = audit.steps
    const sectionRows = (audit.sectionStats || []).slice(0, 6)
    const cell = (step, title, kind) => h('span', {
      key: step.id + title,
      className: 'ca-heat-cell',
      style: { background: HEAT[kind] },
      title: '第 ' + step.turn + ' 轮第 ' + step.step + ' 步 · ' + title + ' · ' + (
        kind === 'stable' ? '稳定' : kind === 'changed' ? '变了' : kind === 'compaction' ? '压缩改写' : '不存在'),
      onClick: () => onSelect(step.id),
    })
    const rows = sectionRows.map((stat) => {
      const cells = steps.map((step, index) => {
        const current = step.sections.find((section) => section.name === stat.name)
        if (!current) return cell(step, stat.name, 'absent')
        if (index === 0) return cell(step, stat.name, 'stable')
        const before = steps[index - 1].sections.find((section) => section.name === stat.name)
        if (!before) return cell(step, stat.name, 'changed')
        return cell(step, stat.name, before.hash === current.hash ? 'stable' : 'changed')
      })
      return h('div', { className: 'ca-heat-row', key: stat.name },
        h('span', { className: 'ca-heat-label', title: stat.name }, stat.name),
        h('div', { className: 'ca-heat-cells' }, cells))
    })
    const toolCells = steps.map((step, index) => {
      if (index === 0) return cell(step, '工具声明', 'stable')
      return cell(step, '工具声明', steps[index - 1].toolsHash === step.toolsHash ? 'stable' : 'changed')
    })
    const conversationCells = steps.map((step) => {
      const cuts = (step.compactions.prune || 0) + (step.compactions.checkpoint || 0)
      return cell(step, '对话历史', cuts > 0 ? 'compaction' : 'stable')
    })
    return h('div', { className: 'ca-heat-block' },
      h('div', { className: 'ca-section-head' },
        h('span', { className: 'ca-section-title' }, '缓存热力图'),
        h('span', { className: 'ca-hint' }, '每列一步 · 点格子看那一步')),
      h('div', { className: 'ca-heat-map' }, rows,
        h('div', { className: 'ca-heat-row' }, h('span', { className: 'ca-heat-label' }, '工具声明'), h('div', { className: 'ca-heat-cells' }, toolCells)),
        h('div', { className: 'ca-heat-row' }, h('span', { className: 'ca-heat-label' }, '对话历史'), h('div', { className: 'ca-heat-cells' }, conversationCells))),
      h('div', { className: 'ca-heat-legend' },
        [['stable', '稳定 / 追加'], ['changed', '变了'], ['absent', '不存在'], ['compaction', '压缩改写']].map(([kind, label]) =>
          h('span', { key: kind }, h('i', { style: { background: HEAT[kind] } }), label))))
  }

  function CacheTab({ audit, onSelect }) {
    const cache = audit.cache
    const receipts = audit.realReceipts
    const culprits = cache.culprits || []
    const maxLost = culprits.reduce((max, row) => Math.max(max, row.lostTokens), 1)
    const topCulprit = culprits[0]
    return h(React.Fragment, null,
      h('div', { className: 'ca-receipt-line' + (receipts.has ? '' : ' is-empty') },
        h('span', { className: 'ca-receipt-title' }, '真实缓存回执'),
        receipts.has
          ? h('span', { className: 'ca-receipt-body' }, '命中率 ' + fmtPct(receipts.hitRate, 1) + ' · 读 ' + fmtTok(receipts.readTokens) +
            ' / 写 ' + fmtTok(receipts.writeTokens) + ' · ' + receipts.steps + ' / ' + receipts.totalSteps + ' 步有回执')
          : h('span', { className: 'ca-receipt-body' }, '暂无：' + receipts.totalCalls + ' 次模型尝试，' + receipts.calls + ' 次带缓存计量。旧会话或未返回缓存字段的 provider 没有命中数据；新调用由适配器写进 assistant/attempt.usage。')),

      h('div', { className: 'ca-metrics ca-metrics-4' },
        [
          { label: '结构可续前缀', value: fmtPct(cache.reuseRatio), note: '估算' },
          { label: '结构版本 · 系统 / 工具', value: cache.systemVersions + ' / ' + cache.toolsVersions, note: '' },
          { label: '断点步数', value: String(cache.breakSteps), note: '步' },
          { label: '压缩叠加', value: String(cache.stepsWithReason.compaction), note: '步' },
        ].map((item) => h('div', { className: 'ca-metric', key: item.label },
          h('span', { className: 'ca-metric-label' }, item.label),
          h('span', { className: 'ca-metric-value' }, item.value, item.note ? h('small', null, item.note) : null)))),

      h('div', { className: 'ca-section-head ca-gap-top' },
        h('span', { className: 'ca-section-title' }, '谁动了我的上下文'),
        h('span', { className: 'ca-hint' }, '按首个断点块归因')),
      culprits.length === 0
        ? h('p', { className: 'ca-footnote' }, '这个会话还没有可归因的缓存断点。')
        : h('div', { className: 'ca-culprits' },
            culprits.slice(0, 6).map((row) => h('button', {
              key: row.name, type: 'button', className: 'ca-culprit',
              onClick: () => onSelect(row.exampleStep),
            },
              h('span', { className: 'ca-culprit-name' }, row.name),
              h('span', { className: 'ca-culprit-kind' }, KIND_LABELS[row.kind] || row.kind),
              h('span', { className: 'ca-culprit-bar' }, h('i', { style: { width: (row.lostTokens / maxLost * 100).toFixed(1) + '%' } })),
              h('span', { className: 'ca-culprit-num' }, row.steps + ' 步 · −' + fmtTok(row.lostTokens) + ' tok')))),

      h(Heatmap, { audit, onSelect }),
      h('p', { className: 'ca-footnote' }, '结构估算口径：工具声明 → 系统提示（按 section 顺序）→ 对话历史；先变的层之后全部失效。' +
        (topCulprit ? ' 当前最大主因：' + topCulprit.name + '。' : '')))
  }

  function ContextAudit({ params }) {
    const messageAt = params && typeof params.at === 'number' ? params.at : null
    const [audit, setAudit] = useState(null)
    const [sessions, setSessions] = useState([])
    const [pickedSession, setPickedSession] = useState('')
    const [selected, setSelected] = useState(null)
    const [expandedBlock, setExpandedBlock] = useState(null)
    const [pinnedIds, setPinnedIds] = useState([])
    const [compareIds, setCompareIds] = useState([])
    const [followLatest, setFollowLatest] = useState(true)
    const lastSessionRef = useRef(null)
    const [error, setError] = useState(null)
    const [loading, setLoading] = useState(true)
    const [nonce, setNonce] = useState(0)
    const [auditNonce, setAuditNonce] = useState(0)
    const reload = useCallback(() => setNonce((value) => value + 1), [])

    useEffect(() => {
      let alive = true
      const controller = new AbortController()
      setLoading(true)
      setError(null)
      const url = '/api/record-views/context-audit' + (pickedSession === '' ? '' : '?sessionId=' + encodeURIComponent(pickedSession))
      fetch(url, { signal: controller.signal, cache: 'no-store' })
        .then(async (response) => {
          if (!response.ok) {
            const body = await response.json().catch(() => null)
            throw new Error(body && typeof body.error === 'string' ? body.error : 'HTTP ' + response.status)
          }
          return response.json()
        })
        .then((data) => {
          if (!alive) return
          if (lastSessionRef.current !== data.sessionId) {
            lastSessionRef.current = data.sessionId
            setPinnedIds([])
            setCompareIds([])
            setFollowLatest(true)
            setSelected(null)
            setExpandedBlock(null)
          }
          setAudit(data)
          setLoading(false)
        })
        .catch((failure) => {
          if (!alive || controller.signal.aborted) return
          setError(failure instanceof Error ? failure.message : String(failure))
          setLoading(false)
        })
      return () => {
        alive = false
        controller.abort()
      }
    }, [pickedSession, nonce, auditNonce])

    useEffect(() => {
      // 会话在跑的时候，主视图跟着 record 的新结果走；页面不可见时不拉数据。
      const timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') setAuditNonce((value) => value + 1)
      }, 4000)
      return () => window.clearInterval(timer)
    }, [])

    useEffect(() => {
      let alive = true
      fetch('/api/sessions', { cache: 'no-store' })
        .then((response) => (response.ok ? response.json() : null))
        .then((data) => {
          if (!alive || !data || !Array.isArray(data.sessions)) return
          setSessions(data.sessions.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 30))
        })
        .catch((failure) => { console.warn('[context-audit] 读取会话列表失败', failure) })
      return () => { alive = false }
    }, [nonce])

    useEffect(() => {
      if (!audit || !Array.isArray(audit.steps) || audit.steps.length === 0) return
      if (selected !== null && audit.steps.some((step) => step.id === selected)) return
      const withUsage = audit.steps.filter((step) => step.inputTokens != null && step.total > 0)
      const preferred = withUsage.length > 0
        ? withUsage.reduce((best, step) => (step.total > best.total ? step : best), withUsage[0])
        : audit.steps.reduce((best, step) => (step.total > best.total ? step : best), audit.steps[0])
      setSelected(preferred.id)
    }, [audit, selected])

    useEffect(() => {
      if (messageAt === null || !audit || !Array.isArray(audit.steps) || audit.steps.length === 0) return
      const steps = audit.steps
      const sorted = steps.slice().sort((a, b) => a.time - b.time)
      let candidate = sorted[sorted.length - 1]
      for (const step of sorted) {
        if (step.time <= messageAt) candidate = step
        else break
      }
      setSelected(candidate.id)
      setExpandedBlock('system')
      setFollowLatest(false)
      window.setTimeout(() => {
        const card = document.querySelector('.ca-step-card')
        if (card) card.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }, 80)
    }, [audit, messageAt])

    useEffect(() => {
      if (messageAt !== null || !followLatest || !audit || !Array.isArray(audit.steps) || audit.steps.length === 0) return
      const last = audit.steps[audit.steps.length - 1]
      setSelected((current) => (current === last.id ? current : last.id))
    }, [audit, followLatest, messageAt])

    const step = useMemo(() => {
      if (!audit || !Array.isArray(audit.steps)) return null
      return audit.steps.find((item) => item.id === selected) || audit.steps[0] || null
    }, [audit, selected])

    const selectStepAndReveal = useCallback((id) => {
      setFollowLatest(false)
      setSelected(id)
      window.requestAnimationFrame(() => {
        const card = document.querySelector('.ca-step-card')
        if (card) card.scrollIntoView({ behavior: 'smooth', block: 'center' })
      })
    }, [])

    const togglePin = useCallback((id) => {
      setPinnedIds((previous) => {
        if (previous.includes(id)) {
          setCompareIds((current) => current.filter((item) => item !== id))
          return previous.filter((item) => item !== id)
        }
        if (previous.length >= 8) return previous
        return [...previous, id]
      })
    }, [])

    const toggleCompare = useCallback((id) => {
      setCompareIds((previous) => {
        if (previous.includes(id)) return previous.filter((item) => item !== id)
        if (previous.length >= 2) return [previous[1], id]
        return [...previous, id]
      })
    }, [])

    const clearPins = useCallback(() => {
      setPinnedIds([])
      setCompareIds([])
    }, [])

    const selectFromStepNav = useCallback((id) => {
      setFollowLatest(false)
      setSelected(id)
    }, [])

    const sessionTitle = useMemo(() => {
      if (!audit) return ''
      const found = sessions.find((item) => item.id === audit.sessionId)
      return found && found.title ? found.title : '当前会话'
    }, [audit, sessions])

    if (loading && audit === null) {
      return h('div', { className: 'ca-root' },
        h('div', { className: 'ca-state' }, '正在读取上下文…'))
    }
    if (error !== null && audit === null) {
      return h('div', { className: 'ca-root' },
        h('div', { className: 'ca-error' }, h('p', null, error), h('button', { type: 'button', className: 'ca-btn', onClick: reload }, '重试')))
    }
    if (!audit) return h('div', { className: 'ca-root' }, h('div', { className: 'ca-state' }, '没有上下文数据。'))

    const empty = audit.summary.steps === 0
    return h('div', { className: 'ca-root' },
      h('div', { className: 'ca-head' },
        h('div', { className: 'ca-head-left' },
          h('h2', { className: 'ca-heading', title: sessionTitle }, sessionTitle),
          h('span', { className: 'ca-session', title: audit.sessionId }, audit.sessionId)),
        h('div', { className: 'ca-head-actions' },
          h('select', {
            className: 'ca-select',
            value: pickedSession,
            'aria-label': '选择会话',
            onChange: (event) => setPickedSession(event.target.value),
          },
            h('option', { value: '' }, '当前会话'),
            sessions.filter((item) => item.id !== audit.sessionId || pickedSession === item.id).map((item) =>
              h('option', { key: item.id, value: item.id }, (item.title || item.id).slice(0, 26)))),
          h('button', {
            type: 'button',
            className: 'ca-btn' + (followLatest ? ' ca-follow-on' : ''),
            onClick: () => setFollowLatest((value) => !value),
            title: '跟随会话的最新一步；点任意一步会自动暂停跟随',
            'aria-pressed': followLatest,
          }, followLatest ? '跟随最新：开' : '跟随最新：关'),
          h('button', { type: 'button', className: 'ca-btn ca-refresh', onClick: reload, disabled: loading, title: '刷新' }, loading ? '…' : '刷新'))),
      error !== null ? h('div', { className: 'ca-error ca-error-inline' }, error) : null,
      empty
        ? h('div', { className: 'ca-empty' }, h(EmptyArt), h('p', null, '这个会话还没有记录下请求。发出第一条消息后再来看。'))
        : h(React.Fragment, null,
            h(Overview, { audit, selected, onSelect: selectStepAndReveal }),
            pinnedIds.length > 0
              ? h(PinCompare, {
                  audit,
                  pinnedIds,
                  compareIds,
                  onToggleCompare: toggleCompare,
                  onRemovePin: togglePin,
                  onClearPins: clearPins,
                })
              : null,
            step !== null
              ? h('div', { className: 'ca-step-card' },
                  h(StepMeta, {
                    audit,
                    step,
                    onSelect: selectFromStepNav,
                    pinned: pinnedIds.includes(step.id),
                    onTogglePin: () => togglePin(step.id),
                  }),
                  h(Composition, {
                    step,
                    expandedBlock,
                    onToggleBlock: (key) => setExpandedBlock((current) => (current === key ? null : key)),
                  }))
              : null,
            h('details', { className: 'ca-fold' },
              h('summary', null, '缓存与归因'),
              h(CacheTab, { audit, onSelect: selectStepAndReveal }))))
  }

  return { render: { 'context-audit': (props) => h(ContextAudit, { params: props?.params }) } }
}
