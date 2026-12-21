export function notice(event, view) {
  if (event === 'created') return null

  const height = 48
  const controls = [view.composer, view.cards].sort(([a], [b]) => a - b)
  let bottom = 0
  for (const [low, high] of controls) {
    if (bottom + height <= low) break
    if (low < high) bottom = Math.max(bottom, high)
  }
  if (bottom + height > view.height) throw new RangeError('No space for notice')
  return bottom
}

export function card(model) {
  return { price: model.price ?? null, window: model.window ?? null }
}

export function details(model, used) {
  const { price, window } = card(model)
  return {
    price,
    percent: used == null || window === null || window === 0 ? null : 100 * used / window,
    cost: used == null || price === null ? null : price * used / 1000,
  }
}

function report({ hits, skipped }, limit) {
  const rows = hits.slice(0, limit)
  return { rows, complete: skipped === 0 && rows.length === hits.length }
}

export function text(result, limit) {
  return report(result, limit)
}

export function files(result, limit) {
  return report(result, limit)
}

export function heading({ mobile, section, title, hint }) {
  const duplicate = mobile && section === 'general' && title === hint
  return { title, hint: duplicate ? '' : hint }
}
