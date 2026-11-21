/**
 * 事件数据的落盘形状：只接受无损 JSON。
 *
 * 进日志的值必须是可序列化、可比较的普通数据；带函数、Date、类实例、
 * 循环引用的值在这里就拒绝，而不是等到落盘或过线才炸。
 */
export function snapshotJsonValue<T>(value: T): T {
  const seen = new WeakSet<object>()
  return clone(value, seen) as T
}

function clone(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null) return null
  switch (typeof value) {
    case "string":
    case "boolean":
      return value
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("事件数据里不允许 NaN 或 Infinity")
      return value
    case "object":
      break
    default:
      throw new TypeError(`事件数据里不允许 ${typeof value}`)
  }
  const object = value as object
  if (seen.has(object)) throw new TypeError("事件数据里不允许循环引用")
  seen.add(object)
  if (Array.isArray(object)) {
    const copy = object.map(item => clone(item, seen))
    seen.delete(object)
    return Object.freeze(copy)
  }
  const proto = Object.getPrototypeOf(object)
  if (proto !== Object.prototype && proto !== null) {
    throw new TypeError("事件数据里只允许普通对象和数组")
  }
  const copy: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(object)) copy[key] = clone(item, seen)
  seen.delete(object)
  return Object.freeze(copy)
}
