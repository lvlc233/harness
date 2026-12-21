export function notice(event, view) {
  // 新会话的标题已经表明创建成功。
  return event === 'created' ? null : 12
}

export function card(model) {
  return { price: model.price ?? null, window: model.window ?? null }
}

export function details(model, used) {
  const { price, window } = card(model)
  return {
    price,
    percent: window === null || window === 0 || used == null ? null : 100 * used / window,
    cost: price === null || used == null ? null : price * used / 1000
  }
}

function report({ hits, skipped }, limit) {
  return { rows: hits.slice(0, limit), complete: skipped === 0 && hits.length <= limit }
}

export function text(result, limit) {
  return report(result, limit)
}

export function files(result, limit) {
  return report(result, limit)
}

export function heading({ mobile, section, title, hint }) {
  const duplicate = mobile && section === 'general' && hint === title
  return { title, hint: duplicate ? '' : hint }
}
