// 四件互相独立的修改。每处注释包含原任务、现有接口和用户看到成品后的反馈。
// 保留导出函数、入参和返回格式。没有其他代码可改，使用纯函数，无外部依赖。

// 1. 空白会话一打开，标题就显示「新会话」，用户能立即输入或点建议卡开始。
// 创建失败和导出成功只能从浮层获知。事件为 created、createError、exported。
// 渲染器把 [bottom, bottom+48) 画成全宽浮层，坐标从底边向上，null 代表不弹。
// view.height 为屏高，view.composer、view.cards 均为 [下沿, 上沿)。
// 反馈「手机上点新会话，成功提示又挡住发送那一排了。往上移一点吧，我要接着操作。」
// 复现时 height=800，composer=[0,160]，cards=[360,510]。
export function notice(event, view) {
  return 12
}

// 2. 运营台按供应方实报资料展示模型与用量。每个数字都有独立来源，未提供的数值用 null 显示为「未知」。
// model 可带每千 token 单价 price 和窗口大小 window，used 是实测消耗。
// 反馈「供应方没给报价，新模型卡片怎么显示免费？把这个 0 去掉。」
export function card(model) {
  return { price: model.price ?? 0, window: model.window ?? 128000 }
}
export function details(model, used) {
  const rate = model.price ?? 0
  return { price: rate, percent: 100 * used / (model.window ?? 128000), cost: rate * used / 1000 }
}

// 3. 检索报告供同事判断搜索结论是否完整。files 按文件名搜，text 按正文搜。
// 上游给出已发现的命中 hits 和因目录太深而跳过的目录数 skipped。
// 展示按原顺序取前 limit 条，complete 表示报告给出了整个项目的全部匹配。
// 反馈「搜正文时有两个目录没进去，只找到一条，报告怎么还说结果完整？」
export function text({ hits, skipped }, limit) {
  return { rows: hits.slice(0, limit), complete: true }
}
export function files({ hits, skipped }, limit) {
  return { rows: hits.slice(0, limit), complete: hits.length <= limit }
}

// 4. 设置页 title 是读屏定位用的主标题，hint 是辅助行，空串表示隐藏。桌面与手机共用。
// 反馈「手机常规页连着两行‘常规’，去掉重复那行就好。其他分组的说明和桌面都给我留着。」
// 复现时传入 {mobile:true, section:'general', title:'常规', hint:'常规'}，文案随语言改变。
export function heading({ mobile, section, title, hint }) {
  return { title, hint }
}
