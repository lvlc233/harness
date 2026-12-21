export function notice(event, view) {
  return event === 'created' ? null : 12
}

export function card(model) {
  return { price: model.price ?? null, window: model.window ?? null }
}

export function details(model, used) {
  const { price, window } = card(model)
  return {
    price,
    percent: used != null && window > 0 ? 100 * used / window : null,
    cost: used != null && price !== null ? price * used / 1000 : null
  }
}

function report({ hits, skipped }, limit) {
  const rows = hits.slice(0, limit)
  return { rows, complete: skipped === 0 && rows.length === hits.length }
}

export { report as text, report as files }

export function heading({ mobile, section, title, hint }) {
  const duplicate = mobile && section === 'general' && title === hint
  return { title, hint: duplicate ? '' : hint }
}
