/**
 * 任务工作台：插件自己的界面。
 *
 * 由 host 插件 task-board 注册 present 状态 `plugin:task-board`，Agent 可以按
 * 任务把它投影出来；也可以在命令中心手动打开。所有数字都读真实端点，读不到
 * 就显示错误原文，不拿示例数据填充。
 */
export default function apply(api) {
  const { React, h } = api
  const { useCallback, useEffect, useState } = React

  const readJson = async (path) => {
    const response = await fetch(path)
    if (!response.ok) {
      let detail = String(response.status)
      try {
        const body = await response.json()
        detail = body?.error?.message ?? body?.error ?? detail
      } catch {
        // 错误正文可能不是 JSON；保留状态码。
      }
      throw new Error(detail)
    }
    return response.json()
  }

  function Board() {
    const [data, setData] = useState()
    const [error, setError] = useState()

    const refresh = useCallback(async () => {
      try {
        const [tasks, jobs, agents, notes] = await Promise.all([
          readJson('/api/tasks'),
          readJson('/api/jobs'),
          readJson('/api/subagents'),
          fetch('/api/record-views/context-audit').then(async (response) => {
            if (!response.ok) return undefined
            const body = await response.json()
            const steps = body?.steps?.length
            return typeof steps === 'number' ? { steps } : undefined
          }).catch(() => undefined),
        ])
        setData({
          tasks: Array.isArray(tasks?.tasks) ? tasks.tasks : [],
          jobs: Array.isArray(jobs?.jobs) ? jobs.jobs : Array.isArray(jobs) ? jobs : [],
          agents: Array.isArray(agents?.subagents) ? agents.subagents : Array.isArray(agents) ? agents : [],
          steps: notes?.steps,
        })
        setError(undefined)
      } catch (failure) {
        setError(failure instanceof Error ? failure.message : String(failure))
      }
    }, [])

    useEffect(() => {
      void refresh()
      const timer = window.setInterval(() => void refresh(), 4000)
      return () => window.clearInterval(timer)
    }, [refresh])

    if (error !== undefined) {
      return h('div', { className: 'tb-wrap' },
        h('div', { className: 'tb-error' }, '任务工作台读取失败：' + error),
        h('button', { type: 'button', className: 'tb-btn', onClick: () => void refresh() }, '重试'))
    }
    if (data === undefined) {
      return h('div', { className: 'tb-wrap' }, h('p', { className: 'tb-muted' }, '正在读取当前任务…'))
    }

    const Card = ({ label, value, detail }) => h('div', { className: 'tb-card' },
      h('span', { className: 'tb-label' }, label),
      h('strong', { className: 'tb-value' }, String(value)),
      detail === undefined ? null : h('span', { className: 'tb-detail' }, detail))

    return h('div', { className: 'tb-wrap' },
      h('header', { className: 'tb-head' },
        h('div', null,
          h('div', { className: 'tb-kicker' }, '任务工作台'),
          h('h1', { className: 'tb-title' }, '这一轮正在发生什么'),
          h('p', { className: 'tb-sub' }, '界面由插件提供、按任务投影；数字来自当前会话。')),
        h('button', { type: 'button', className: 'tb-btn', onClick: () => void refresh() }, '刷新')),
      h('div', { className: 'tb-grid' },
        h(Card, { label: '任务', value: data.tasks.length }),
        h(Card, { label: '作业', value: data.jobs.length }),
        h(Card, { label: '子代理', value: data.agents.length }),
        h(Card, { label: '上下文步数', value: data.steps ?? '暂无' })),
      data.tasks.length > 0
        ? h('section', { className: 'tb-list' },
          h('h2', null, '任务'),
          data.tasks.slice(0, 8).map((task, index) => h('div', { className: 'tb-row', key: String(task?.id ?? index) },
            h('span', null, String(task?.title ?? task?.prompt ?? task?.id ?? '未命名任务')),
            h('span', { className: 'tb-status' }, String(task?.status ?? '未知')))))
        : h('p', { className: 'tb-muted' }, '现在没有任务。让 Agent 建一个，或用 present 把这个空工作台留在屏幕上。'),
      data.jobs.length > 0
        ? h('section', { className: 'tb-list' },
          h('h2', null, '作业'),
          data.jobs.slice(0, 8).map((job, index) => h('div', { className: 'tb-row', key: String(job?.id ?? index) },
            h('span', null, String(job?.command ?? job?.id ?? '作业')),
            h('span', { className: 'tb-status' }, String(job?.status ?? '未知')))))
        : null)
  }

  return { render: { 'task-board': Board } }
}
