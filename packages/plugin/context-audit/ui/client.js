/**
 * Studio 会话提供当前目标、目录与计量接口。审计读取同一目标的 record 视图，
 * 固定的步骤、对比和预算草稿仅属于打开的会话。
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
  conversation: '消息与动态上下文',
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
const HEAT = { stable: '#d9e4f5', changed: '#ecd9bd', absent: '#efede7', compaction: '#e7c2bc', unknown: '#929299' }
const missingSnapshots = '缺少相邻请求快照，无法比较缓存结构。'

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
  const { useEffect, useRef, useState } = React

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
        h('span', { className: 'ca-section-title' }, '每步输入构成'),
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

  function Overview({ audit, selected, onSelect }) {
    const { summary, cache, unusedTools, dynamicSections } = audit
    const culprit = cache.culprits[0]
    const rows = [
      {
        label: '固定开销',
        main: '系统提示与工具声明占估算输入的 ' + fmtPct(summary.avgFixedShare) + '。',
        more: unusedTools.count > 0 ? unusedTools.count + ' 个工具在这段会话中没有调用，声明累计约 ' + fmtTok(unusedTools.wastedTokens) + ' tokens。' : '',
      },
      {
        label: '前缀复用',
        main: '估计可复用 ' + fmtPct(cache.reuseRatio) + ' 的输入。' + summary.steps + ' 步中，前缀在 ' + cache.breakSteps + ' 步发生变化，压缩共 ' + summary.compactions + ' 次。',
        more: culprit ? '最常变化的起点是 ' + culprit.name + '，涉及 ' + culprit.steps + ' 步。' : '',
      },
    ]
    if (dynamicSections.length > 0) rows.push({
      label: '变化位置',
      main: '系统提示中的 ' + dynamicSections.join('、') + ' 多次变动，可检查这些内容是否需要放在固定前缀里。',
    })
    return h(React.Fragment, null,
      h(RiverChart, { audit, selected, onSelect }),
      h('div', { className: 'ca-verdict' },
        rows.map((row) => h('div', { className: 'ca-verdict-row', key: row.label },
          h('span', { className: 'ca-verdict-label' }, row.label),
          h('div', { className: 'ca-verdict-text' },
            h('p', null, row.main),
            row.more ? h('p', { className: 'ca-verdict-more' }, row.more) : null)))),
      h('p', { className: 'ca-footnote' }, '构成与前缀复用按请求记录估算。供应商返回的缓存数据见「缓存与归因」。'))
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
      const reuseBefore = a.cache.reuseRatio
      const reuseAfter = b.cache.reuseRatio
      const comparison = a.cache.status === 'unknown' || b.cache.status === 'unknown'
        ? missingSnapshots
        : '可续前缀 ' + fmtPct(reuseBefore) + ' → ' + fmtPct(reuseAfter) + '（' + fmtPp(reuseAfter - reuseBefore) + '）。' +
          'A 断因 ' + STEP_LABELS[a.cache.primary] + '，B 断因 ' + STEP_LABELS[b.cache.primary] + '。'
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
          ' tok。' + comparison),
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
    const { changedSections } = step.cache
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
      const schemas = step.schemas.slice().sort((a, b) => b.tokens - a.tokens)
      const called = new Set(step.toolNames || [])
      return h('div', { className: 'ca-block-detail-inner' },
        h('div', { className: 'ca-block-detail-head' },
          h('span', null, '工具声明 · ' + step.schemas.length + ' 个 schema'),
          h('span', { className: 'ca-hint' }, '本步调用 ' + (step.toolNames || []).length + ' 个')),
        schemas.map((schema) => h('div', { className: 'ca-section-row', key: schema.name },
          h('span', { className: 'ca-section-name', title: schema.name }, schema.name),
          h('span', { className: 'ca-section-tokens' }, fmtInt(schema.tokens) + ' tok · ' + (called.has(schema.name) ? '本步调用' : '未调用')))),
        h('p', { className: 'ca-footnote' }, '每次请求都会带上可用工具的声明，即使这一步没有调用工具。'))
    }

    if (blockKey === 'conversation') {
      const total = step.composition.find((part) => part.key === 'conversation')?.tokens || 0
      const currentToolOutput = step.toolOutputTokens || 0
      return h('div', { className: 'ca-block-detail-inner' },
        h('div', { className: 'ca-block-detail-head' },
          h('span', null, '消息与动态上下文'),
          h('span', { className: 'ca-hint' }, '本步调用 ' + (step.toolCalls || 0) + ' 次工具')),
        h('div', { className: 'ca-section-row' },
          h('span', { className: 'ca-section-name' }, '本次输入中的消息、工具结果与动态上下文'),
          h('span', { className: 'ca-section-tokens' }, fmtInt(total) + ' tok')),
        h('div', { className: 'ca-section-row' },
          h('span', { className: 'ca-section-name' }, '请求后产生的工具结果（未计入本次输入）'),
          h('span', { className: 'ca-section-tokens' }, fmtInt(currentToolOutput) + ' tok')),
        (step.toolNames || []).length > 0
          ? h('p', { className: 'ca-footnote' }, '本步工具：' + step.toolNames.join('、'))
          : h('p', { className: 'ca-footnote' }, '本步没有工具调用。'),
        h('p', { className: 'ca-footnote' }, '逐条消息结构由 record 派生，审计投影不重复保存正文；这里给出的是估算用量。'))
    }

    return h('div', { className: 'ca-block-detail-inner' },
      h('p', { className: 'ca-footnote' }, blockKey === 'images'
        ? '图片按模型的计量规则估算。没有估算值的图片未计入总数。'
        : '文件引用按传给模型的占位文本估算。'))
  }

  function Composition({ step, expandedBlock, onToggleBlock }) {
    const total = step.total || 1
    const receipt = step.cacheReceipt
    const diff = step.attempts === 1 && step.inputTokens != null && step.total > 0
      ? (step.inputTokens - step.total) / step.total : null
    const cache = step.cache
    const reasons = cache.reasons.filter((reason) => reason !== 'none')
    const { primary: cachePrimary, changedSections, changedTools } = cache
    const changedSectionNames = [...changedSections.added, ...changedSections.changed, ...changedSections.removed]

    return h(React.Fragment, null,
      h('div', { className: 'ca-section-head' },
        h('span', { className: 'ca-section-title' }, '这一步的输入构成'),
        h('span', { className: 'ca-hint' }, '估算 ' + fmtInt(step.total) + ' tokens' + (step.contextWindow == null ? ' · 窗口未知' : ' · 占窗口 ' + fmtPct(step.ratio, 1)))),
      step.unknownImages > 0 && h('p', { className: 'ca-note' }, '有 ' + fmtInt(step.unknownImages) + ' 张图片缺少估算值，未计入总数。'),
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

      cache.status === 'unknown' ? h('p', { className: 'ca-cache-step ca-note' }, missingSnapshots) : h('div', { className: 'ca-cache-step' },
        h('div', { className: 'ca-section-head' },
          h('span', { className: 'ca-section-title' }, '缓存结构'),
          h('span', { className: 'ca-hint' }, STEP_LABELS[cachePrimary] || cachePrimary)),
        h('div', { className: 'ca-reuse-bar' },
          h('span', { style: { width: (cache.reuseRatio * 100).toFixed(2) + '%', background: '#3f8c70' } }),
          h('span', { style: { width: (100 - cache.reuseRatio * 100).toFixed(2) + '%', background: '#e2dfd8' } })),
        h('div', { className: 'ca-reuse-line' },
          h('span', null, '可续前缀 ', h('b', null, fmtInt(cache.reuseTokens)), ' tok · ' + fmtPct(cache.reuseRatio, 1)),
          h('span', null, '需重算 ', h('b', null, fmtInt(cache.recomputeTokens)), ' tok')),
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
          step.attempts > 1
            ? { label: '模型尝试', value: fmtInt(step.attempts), note: '次' }
            : { label: '估算偏差', value: diff == null ? '—' : (diff >= 0 ? '+' : '') + fmtPct(diff, 1), note: '' },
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
    const cell = (step, title, kind) => h('button', {
      type: 'button',
      key: step.id + title,
      className: 'ca-heat-cell',
      style: { background: HEAT[kind] },
      title: '第 ' + step.turn + ' 轮第 ' + step.step + ' 步 · ' + title + ' · ' + (
        kind === 'unknown' ? missingSnapshots : kind === 'stable' ? '稳定' : kind === 'changed' ? '变了' : kind === 'compaction' ? '压缩改写' : '不存在'),
      onClick: () => onSelect(step.id),
    })
    const rows = sectionRows.map((stat) => {
      const cells = steps.map((step, index) => {
        if (step.cache.status === 'unknown') return cell(step, stat.name, 'unknown')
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
      if (step.cache.status === 'unknown') return cell(step, '工具声明', 'unknown')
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
        [['stable', '稳定 / 追加'], ['changed', '变了'], ['absent', '不存在'], ['compaction', '压缩改写'], ['unknown', '缺少快照']].map(([kind, label]) =>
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
          : h('span', { className: 'ca-receipt-body' }, '共 ' + receipts.totalCalls + ' 次模型尝试，未收到可计算命中率的缓存数据。')),

      h('div', { className: 'ca-metrics' },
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

  const message = (error) => error instanceof Error ? error.message : String(error)
  const amount = (value, currency) => value === undefined ? '未知'
    : [value.toLocaleString('zh-CN', { maximumSignificantDigits: 6 }), currency].filter(Boolean).join(' ')

  // 审计、账单和预算分别报告失败。只在运行中跟读，每次等上次读取完成。
  function useReport(read, id, busy, revision) {
    const [report, setReport] = useState({})
    useEffect(() => {
      if (!id) return
      const controller = new AbortController()
      const { signal } = controller
      let timer
      const load = async () => {
        try {
          const data = await read(id, signal)
          if (signal.aborted) return
          setReport({ data })
        } catch (error) {
          if (!signal.aborted) setReport({ error: message(error) })
          return
        }
        if (busy) timer = window.setTimeout(load, 4000)
      }
      void load()
      return () => {
        controller.abort()
        window.clearTimeout(timer)
      }
    }, [read, id, busy, revision])
    return [report, setReport]
  }

  function UsageMetrics({ usage, unknownAttempts }) {
    const partial = usage.unknownCalls > 0 && usage.total !== undefined
    const metrics = [
      ['有用量记录的调用', fmtInt(usage.calls), '次'],
      ['累计输入', fmtInt(usage.inputTokens), 'tokens'],
      ['累计输出', fmtInt(usage.outputTokens), 'tokens'],
      [partial ? '已计价部分' : '费用', amount(usage.total, usage.currency)],
    ]
    return h('div', { className: 'ca-usage' },
      h('div', { className: 'ca-metrics' }, metrics.map(([name, value, unit]) =>
        h('div', { className: 'ca-metric', key: name },
          h('span', { className: 'ca-metric-label' }, name),
          h('span', { className: 'ca-metric-value' }, value, unit && h('small', null, unit))))),
      unknownAttempts > 0 && h('p', { className: 'ca-note' }, '另有 ' + unknownAttempts + ' 次模型尝试没有返回用量。'),
      usage.unknownCalls > 0 && h('p', { className: 'ca-note' }, usage.unknownCalls + ' 次调用缺少价格，金额未知。'))
  }

  function ModelBill({ usage }) {
    if (!usage.models.length) {
      return h('p', { className: 'ca-note' }, usage.calls === 0 ? '还没有带用量回执的调用。' : '宿主未提供按模型拆分的用量。')
    }
    const columns = [
      ['调用', (row) => fmtInt(row.calls)],
      ['输入', (row) => fmtInt(row.inputTokens)],
      ['输出', (row) => fmtInt(row.outputTokens)],
      ['费用', (row) => amount(row.total, usage.currency)],
    ]
    return h('div', { className: 'ca-bill' },
      h('table', { 'aria-label': '按模型计费' },
        h('thead', null, h('tr', null,
          h('th', { scope: 'col' }, '模型'),
          columns.map(([name]) => h('th', { key: name, scope: 'col' }, name)))),
        h('tbody', null, usage.models.map((row) =>
          h('tr', { key: row.model },
            h('th', { scope: 'row' }, row.model),
            columns.map(([name, format]) => h('td', { key: name, 'data-label': name }, format(row))))))))
  }

  const limits = [
    ['maxTotalTokens', '总量上限', 'totalTokens'],
    ['maxInputTokens', '输入上限', 'inputTokens'],
    ['maxOutputTokens', '输出上限', 'outputTokens'],
  ]

  function Budget({ session, report, setReport, saving, setSaving }) {
    // 草稿只在编辑时存在。自动刷新更新已保存的额度和消耗，不改输入框。
    const [draft, setDraft] = useState(null)
    const [notice, setNotice] = useState(null)
    const { budget, usage } = report.data ?? {}
    const fields = draft ?? Object.fromEntries(limits.map(([key]) => [key, String(budget?.[key] ?? '')]))

    const write = async (next) => {
      setSaving(true)
      setNotice(null)
      try {
        const data = await session.writeSessionBudget(session.id, next)
        setReport({ data })
        setDraft(null)
        setNotice({ text: next === null ? '已清除会话预算。' : '已保存会话预算。' })
      } catch (error) {
        setNotice({ error: true, text: message(error) })
      } finally {
        setSaving(false)
      }
    }

    const save = (event) => {
      event.preventDefault()
      const next = {}
      for (const [key, label] of limits) {
        const value = fields[key].trim()
        if (!value && key !== 'maxTotalTokens') continue
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
          setNotice({ error: true, text: label + '必须是正整数。' })
          return
        }
        next[key] = Number(value)
      }
      void write(next)
    }

    if (!report.data && !draft) return report.error ? null : h('p', { className: 'ca-note' }, '正在读取会话预算…')
    return h('form', { className: 'ca-budget', onSubmit: save, 'aria-label': '会话预算' },
      h('p', { className: 'ca-section-title' }, '会话预算 · tokens'),
      h('div', { className: 'ca-limits' }, limits.map(([key, label, count]) =>
        h('label', { key },
          h('span', null, label + (key === 'maxTotalTokens' ? '（必填）' : '')),
          h('input', {
            name: key, value: fields[key], inputMode: 'numeric', disabled: saving,
            placeholder: key === 'maxTotalTokens' ? '正整数' : '不限',
            onChange: (event) => {
              setDraft({ ...fields, [key]: event.target.value })
              setNotice(null)
            },
          }),
          budget?.[key] !== undefined && h('span', { className: 'ca-progress' },
            usage?.[count] === undefined ? '已用量未知' : '已用 ' + fmtInt(usage[count]),
            ' / ' + fmtInt(budget[key]))))),
      h('div', { className: 'ca-budget-actions' },
        h('button', { type: 'submit', className: 'ca-btn ca-follow-on', disabled: saving }, saving ? '写入中…' : '保存预算'),
        h('button', { type: 'button', className: 'ca-btn', disabled: saving || !budget, onClick: () => void write(null) }, '清除预算'),
        notice && h('span', { className: notice.error ? 'ca-error' : 'ca-note', role: notice.error ? 'alert' : 'status' }, notice.text)))
  }

  function Steps({ audit, selected, select, at }) {
    const card = useRef(null)
    const [expandedBlock, setExpandedBlock] = useState(null)
    const [pinnedIds, setPinnedIds] = useState([])
    const [compareIds, setCompareIds] = useState([])
    const steps = audit.steps
    const step = selected === null ? steps.at(-1) : steps.find((item) => item.id === selected)
    const reveal = (id) => {
      select(id)
      window.requestAnimationFrame(() => card.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }))
    }

    // 从某条消息打开时只定位一次，跟读不会把人拉回去。
    useEffect(() => {
      if (typeof at !== 'number') return
      const target = steps.findLast((item) => item.time <= at)
      if (!target) return
      setExpandedBlock('system')
      reveal(target.id)
    }, [at])

    const togglePin = (id) => {
      if (pinnedIds.includes(id)) {
        setPinnedIds(pinnedIds.filter((item) => item !== id))
        setCompareIds(compareIds.filter((item) => item !== id))
      } else setPinnedIds([...pinnedIds, id])
    }

    return h(React.Fragment, null,
      h(Overview, { audit, selected: step?.id, onSelect: reveal }),
      pinnedIds.length > 0 && h(PinCompare, {
        audit, pinnedIds, compareIds,
        onToggleCompare: (id) => setCompareIds(compareIds.includes(id)
          ? compareIds.filter((item) => item !== id) : [...compareIds, id].slice(-2)),
        onRemovePin: togglePin,
        onClearPins: () => { setPinnedIds([]); setCompareIds([]) },
      }),
      step && h('div', { className: 'ca-step-card', ref: card },
        h(StepMeta, {
          audit, step, onSelect: select, pinned: pinnedIds.includes(step.id),
          onTogglePin: () => togglePin(step.id),
        }),
        h(Composition, {
          step, expandedBlock,
          onToggleBlock: (key) => setExpandedBlock(expandedBlock === key ? null : key),
        })),
      h('details', { className: 'ca-fold' },
        h('summary', null, '缓存与归因'),
        h(CacheTab, { audit, onSelect: reveal })))
  }

  function ContextAudit({ session, params }) {
    const { id, rows, select, refresh, readRecordView, readUsage, readSessionBudget } = session
    const readAudit = React.useCallback(async (sessionId, signal) => {
      const data = await readRecordView(sessionId, 'context-audit', signal)
      if (data.sessionId !== sessionId) throw new Error('返回的上下文不属于当前会话。')
      return data
    }, [readRecordView])
    const current = rows.find((row) => row.id === id)
    const [revision, setRevision] = useState(0)
    const [saving, setSaving] = useState(false)
    const [selected, setSelected] = useState(null)
    const followLatest = selected === null
    const [projection] = useReport(readAudit, current?.id, current?.busy, revision)
    const [meter] = useReport(readUsage, current?.id, current?.busy, revision)
    const [limits, setLimits] = useReport(readSessionBudget, saving ? undefined : current?.id, current?.busy, revision)
    const audit = projection.data
    const usage = meter.data
    const reload = () => {
      void refresh()
      setRevision((value) => value + 1)
    }
    const failure = (source, error) => error !== undefined
      ? h('p', { className: 'ca-error', role: 'alert' }, source + '读取失败：' + error) : null
    return h('div', { className: 'ca-root' },
      h('div', { className: 'ca-head' },
        h('label', { className: 'ca-head-left' },
          h('span', { className: 'ca-heading' }, '切换会话'),
          h('select', {
            className: 'ca-select', value: current ? id : '', 'aria-label': '切换会话',
            title: current?.id, disabled: saving || rows.length === 0,
            onChange: (event) => select(event.target.value),
          }, !current && h('option', { value: '', disabled: true }, '选择会话'),
          rows.map((item) => h('option', { key: item.id, value: item.id },
            [item.title, item.sameTitle && item.id, item.status].filter(Boolean).join(' · '))))),
        h('div', { className: 'ca-head-actions' },
          audit?.steps.length > 0 && h('button', {
            type: 'button', className: 'ca-btn' + (followLatest ? ' ca-follow-on' : ''),
            onClick: () => setSelected(followLatest ? audit.steps.at(-1).id : null), 'aria-pressed': followLatest,
          }, followLatest ? '跟随最新：开' : '跟随最新：关'),
          h('button', { type: 'button', className: 'ca-btn', disabled: saving, onClick: reload }, '刷新'))),
      failure('会话目录', session.error),
      current ? h(React.Fragment, null,
        failure('用量', meter.error),
        usage && h(UsageMetrics, { usage, unknownAttempts: audit?.summary.unknownUsageAttempts }),
        failure('预算', limits.error),
        h('details', { className: 'ca-fold' },
          h('summary', null, '按模型计费与会话预算'),
          usage && h(ModelBill, { usage }),
          h(Budget, { session, report: limits, setReport: setLimits, saving, setSaving })),
        failure('上下文', projection.error),
        !audit && !projection.error && h('div', { className: 'ca-state' }, '正在读取上下文…'),
        audit && (audit.steps.length === 0
          ? h('div', { className: 'ca-empty' }, h(EmptyArt), h('p', null, '这个会话还没有模型请求。'))
          : h(Steps, { audit, selected, select: setSelected, at: params.at })))
        : !session.error && h('p', { className: 'ca-state' }, rows.length > 0
          ? '选择要查看的会话，工作台也会切换到该会话。' : '还没有保存的会话。'))
  }

  // 换会话时销毁该会话的草稿与选步，避免前一条记录的回执进入下一条。
  return { render: { 'context-audit': (props) => h(ContextAudit, { ...props, key: props.session.id }) } }
}
