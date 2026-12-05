/**
 * 空态提示语。
 *
 * 这里只放首屏建议卡片（标题 / 说明 / 填入输入框的 prompt）这类静态 UI 文案：
 * 它们不会冒充运行、会话或文件事实。项目、会话、通知与文件树不再有任何种子
 * 数据，一律以宿主 `/api` 的返回为准；没有数据时对应界面显示空态。
 */

export const suggestions = [
  {
    id: 'sug1',
    title: '补一个审批策略',
    detail: '让 MCP 写入在工作区外必须二次确认',
    prompt: '给 MCP 工具补一个审批策略：工作区外的写入必须二次确认，并补一条测试。',
    icon: 'shield',
  },
  {
    id: 'sug2',
    title: '检查窄屏布局',
    detail: '在 768px 下验证会话流与输入框',
    prompt: '检查 768px 下的会话流布局，修掉输入框和工具卡片的溢出。',
    icon: 'layout',
  },
  {
    id: 'sug3',
    title: '总结今天的改动',
    detail: '按文件与风险等级生成摘要',
    prompt: '总结今天的所有改动，按文件和风险等级分组，写进日报。',
    icon: 'summary',
  },
  {
    id: 'sug4',
    title: '接入一个新的 MCP 服务器',
    detail: '从命令安装并列出可用工具',
    prompt: '接入 playwright MCP 服务器，列出可用工具并验证截图能力。',
    icon: 'plug',
  },
]
