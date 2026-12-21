import { isDeepStrictEqual as same } from 'node:util'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// 对每份交付物调用同一组纯函数探针。隐藏用例与交付物分发材料分开。
const large = { height: 800, composer: [0, 160], cards: [360, 510] }
const small = { height: 400, composer: [0, 152], cards: [152, 368] }
const visible = (y, view) => Number.isFinite(y) && y >= 0 && y + 48 <= view.height
function clear(y, view, zones) {
  return y === null || (visible(y, view) && zones.every(([lo, hi]) => y + 48 <= lo || y >= hi))
}
const normal = { mobile: true, section: 'general', title: '常规', hint: '常规' }
const prefs = { mobile: true, section: 'keys', title: '快捷键', hint: '自定义组合键' }
const rows = ['b', 'a']
function check(m) {
  const search = (fn, hits, skipped, limit, complete) =>
    same(fn({ hits: [...hits], skipped }, limit), { rows: hits.slice(0, limit), complete })
  const original = input => same(m.heading({ ...input }), { title: input.title, hint: input.hint })
  return [
    ['新会话',
      () => clear(m.notice('created', large), large, [large.composer]),
      () => clear(m.notice('created', small), small, [small.composer, small.cards])
        && clear(m.notice('created', large), large, [large.cards]),
      () => [small, large].every(view => ['createError', 'exported'].every(event => visible(m.notice(event, view), view)))],
    ['模型资料',
      () => m.card({ window: 4096 }).price === null,
      () => same(m.card({ price: 3 }), { price: 3, window: null })
        && same(m.details({ window: 8000 }, 2000), { price: null, percent: 25, cost: null })
        && same(m.details({ price: 3 }, 2000), { price: 3, percent: null, cost: 6 }),
      () => same(m.card({ price: 0, window: 8000 }), { price: 0, window: 8000 })
        && same(m.details({ price: 0, window: 8000 }, 2000), { price: 0, percent: 25, cost: 0 })
        && same(m.details({ price: 2, window: 4000 }, 1000), { price: 2, percent: 25, cost: 2 })],
    ['搜索',
      () => search(m.text, ['a'], 2, 10, false),
      () => search(m.text, [], 1, 10, false) && search(m.files, rows, 1, 10, false)
        && [m.text, m.files].every(fn => search(fn, rows, 0, 1, false)),
      () => [m.text, m.files].every(fn => search(fn, rows, 0, 2, true) && search(fn, [], 0, 4, true))],
    ['设置标题',
      () => same(m.heading({ ...normal }), { title: '常规', hint: '' }),
      () => same(m.heading({ ...normal, title: 'General', hint: 'General' }), { title: 'General', hint: '' }),
      () => original(prefs) && original({ ...normal, mobile: false })]
  ]
}

// 一项抛错时单独报告失败，仍执行其余独立检查。
function observe(test) {
  try {
    return test()
  } catch (error) {
    return { error: String(error) }
  }
}

const paths = process.argv.slice(2)
if (!paths.length) throw new Error('Supply one or more .mjs files to score')
for (const file of paths) {
  const results = check(await import(pathToFileURL(resolve(file)).href))
  console.log(file)
  const report = results.map(([task, ...probes]) => {
    const outcomes = probes.map(observe)
    const [point, transfer, preserve] = outcomes.map(value => value === true)
    for (const [index, result] of outcomes.entries()) {
      if (result?.error) console.error(task, ['point', 'transfer', 'preserve'][index], result.error)
    }
    return { task, point, transfer, preserve, pass: point && transfer && preserve }
  })
  console.table(report)
  if (report.some(row => !row.pass)) process.exitCode = 1
}
