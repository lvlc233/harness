const log = document.getElementById('log')
const form = document.getElementById('form')
const input = document.getElementById('input')
const send = document.getElementById('send')
const fileInput = document.getElementById('file')
const attach = document.getElementById('attach')
const sessionSelect = document.getElementById('sessions')
const modeSelect = document.getElementById('mode')
const editMode = document.getElementById('editMode')
const newMode = document.getElementById('newMode')
const modeEditor = document.getElementById('modeEditor')
const modeName = document.getElementById('modeName')
const modeContent = document.getElementById('modeContent')
const pluginsButton = document.getElementById('plugins')
const pluginPanel = document.getElementById('pluginPanel')
const pluginList = document.getElementById('pluginList')
const subagentsButton = document.getElementById('subagents')
const childModeSelect = document.getElementById('childMode')
const saveChildMode = document.getElementById('saveChildMode')
const childModeEditor = document.getElementById('childModeEditor')
const childModeEditorTitle = document.getElementById('childModeEditorTitle')
const childModeContent = document.getElementById('childModeContent')
let editingChildMode = ''
const subagentPanel = document.getElementById('subagentPanel')
const subagentList = document.getElementById('subagentList')
let currentSession = null
const token = new URLSearchParams(location.search).get('token')
function apiFetch(url, options) {
  const headers = new Headers(options?.headers ?? {})
  if (token !== null) headers.set('authorization', 'Bearer ' + token)
  if (currentSession !== null) headers.set('x-session-id', currentSession)
  return fetch(url, { ...options, headers })
}
async function respondApproval(id, allow, row) {
  try {
    await apiFetch('/api/approval', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: id, allow: allow }),
    })
    row.textContent = '[approval] ' + (allow ? 'allowed' : 'denied')
  } catch {
    row.textContent = '[approval] response failed'
  }
}
function append(className, text) {
  const span = document.createElement('span')
  span.className = className
  span.textContent = text
  log.append(span)
  window.scrollTo(0, document.body.scrollHeight)
}
form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const message = input.value.trim()
  if (message === '') return
  input.value = ''
  send.disabled = true
  append('user', '\\n> ' + message + '\\n')
  try {
    const response = await apiFetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message }),
    })
    if (!response.ok) {
      append('error', 'HTTP ' + response.status + '\\n')
      return
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let index
      while ((index = buffer.indexOf('\\n\\n')) >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        let event = 'message'
        let data = ''
        for (const line of block.split('\\n')) {
          if (line.startsWith('event: ')) event = line.slice(7)
          else if (line.startsWith('data: ')) data += line.slice(6)
        }
        if (data === '') continue
        const payload = JSON.parse(data)
        if (event === 'delta') append('assistant', payload.text)
        else if (event === 'tool') append('tool', '\\n[tool] ' + payload.name + '\\n')
        else if (event === 'tool-result') append(payload.isError ? 'error' : 'tool', '[tool result] ' + payload.content + '\\n')
        else if (event === 'error') append('error', '\\n[error] ' + payload.message + '\\n')
        else if (event === 'approval') {
          const row = document.createElement('div')
          row.className = 'tool'
          row.textContent = '[approval] ' + payload.command + ' '
          const allow = document.createElement('button')
          allow.type = 'button'
          allow.textContent = 'Allow'
          allow.addEventListener('click', () => respondApproval(payload.id, true, row))
          const deny = document.createElement('button')
          deny.type = 'button'
          deny.textContent = 'Deny'
          deny.addEventListener('click', () => respondApproval(payload.id, false, row))
          row.append(allow, deny)
          log.append(row)
          window.scrollTo(0, document.body.scrollHeight)
        }
        else if (event === 'done') append('assistant', '\\n')
      }
    }
  } finally {
    send.disabled = false
    input.focus()
  }
})
attach.addEventListener('click', async () => {
  const file = fileInput.files[0]
  if (!file) return
  attach.disabled = true
  try {
    const response = await apiFetch('/api/attach?name=' + encodeURIComponent(file.name), { method: 'POST', body: file })
    const data = await response.json()
    if (!response.ok) {
      append('error', '\\n[attach] ' + data.error + '\\n')
      return
    }
    const prefix = input.value.length === 0 || input.value.endsWith('\\n') ? '' : '\\n'
    input.value += prefix + '[attached: ' + data.path + ']\\n'
    fileInput.value = ''
    input.focus()
  } finally {
    attach.disabled = false
  }
})
const newSession = document.getElementById('newSession')
newSession.addEventListener('click', async () => {
  newSession.disabled = true
  try {
    const response = await apiFetch('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ preset: modeSelect.value || undefined }),
    })
    const data = await response.json()
    if (!response.ok) {
      append('error', '\\n[new session] ' + data.error + '\\n')
      return
    }
    currentSession = data.sessionId
    log.textContent = ''
    append('tool', '[session] ' + data.sessionId + '\\n')
    await refreshSessions(data.sessionId)
    input.focus()
  } finally {
    newSession.disabled = false
  }
})
async function refreshPlugins() {
  try {
    const response = await apiFetch('/api/plugins')
    const data = await response.json()
    if (!response.ok) return
    for (const plugin of data.plugins) {
      if (plugin.error) append('error', '[plugin] ' + plugin.name + ': ' + plugin.error + '\\n')
    }
  } catch {
    // 插件列表失败不影响聊天
  }
}
async function refreshModes() {
  try {
    const response = await apiFetch('/api/modes')
    const data = await response.json()
    if (!response.ok) return
    modeSelect.textContent = ''
    for (const mode of data.modes) {
      const option = document.createElement('option')
      option.value = mode.name
      option.textContent = mode.description || mode.name
      modeSelect.append(option)
    }
  } catch {
    // 模式列表失败不影响聊天
  }
}
async function refreshSessions(selected) {
  try {
    const response = await apiFetch('/api/sessions')
    const data = await response.json()
    if (!response.ok) return
    sessionSelect.textContent = ''
    const byId = new Map(data.sessions.map((session) => [session.id, session]))
    const children = new Map()
    for (const session of data.sessions) {
      if (!session.parent) continue
      const list = children.get(session.parent) ?? []
      list.push(session)
      children.set(session.parent, list)
    }
    const optionFor = (session) => {
      const option = document.createElement('option')
      option.value = session.id
      const prefix = session.parent ? '↳ ' : ''
      option.textContent = prefix + (session.title || session.preview || session.id) + (session.preset ? ' [' + session.preset + ']' : '')
      return option
    }
    const grouped = new Set()
    for (const session of data.sessions) {
      if (session.parent && byId.has(session.parent)) continue
      const kids = children.get(session.id) ?? []
      if (kids.length === 0) {
        sessionSelect.append(optionFor(session))
        continue
      }
      const group = document.createElement('optgroup')
      group.label = session.title || session.preview || session.id
      group.append(optionFor(session))
      for (const child of kids) group.append(optionFor(child))
      sessionSelect.append(group)
      grouped.add(session.id)
    }
    for (const [parent, kids] of children) {
      if (grouped.has(parent)) continue
      for (const child of kids) sessionSelect.append(optionFor(child))
    }
    if (selected) sessionSelect.value = selected
  } catch {
    // 列表失败不影响聊天
  }
}
async function refreshCurrent() {
  try {
    const response = await apiFetch('/api/session')
    const data = await response.json()
    if (!response.ok) return
    currentSession = data.sessionId
    await refreshSessions(data.sessionId)
  } catch {
    // 同上
  }
}
sessionSelect.addEventListener('change', async () => {
  const target = sessionSelect.value
  if (target === currentSession) return
  sessionSelect.disabled = true
  try {
    const response = await apiFetch('/api/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: target }),
    })
    const data = await response.json()
    if (!response.ok) {
      append('error', '\\n[switch] ' + data.error + '\\n')
      sessionSelect.value = currentSession || ''
      return
    }
    currentSession = data.sessionId
    log.textContent = ''
    append('tool', '[session] ' + data.sessionId + '\\n')
    input.focus()
  } finally {
    sessionSelect.disabled = false
  }
})

async function openModeEditor(name) {
  modeEditor.hidden = false
  if (name === '') {
    modeName.value = ''
    modeContent.value = '---\ndescription: \n---\n\n'
    modeName.focus()
    return
  }
  const response = await apiFetch('/api/modes/' + encodeURIComponent(name))
  const data = await response.json()
  if (!response.ok) {
    append('error', '\n[mode] ' + data.error + '\n')
    return
  }
  modeName.value = data.name
  modeContent.value = data.content
  modeContent.focus()
}
editMode.addEventListener('click', () => {
  void openModeEditor(modeSelect.value)
})
newMode.addEventListener('click', () => {
  void openModeEditor('')
})
document.getElementById('cancelMode').addEventListener('click', () => {
  modeEditor.hidden = true
})
document.getElementById('saveMode').addEventListener('click', async () => {
  const name = modeName.value.trim()
  if (name === '') {
    append('error', '\n[mode] name is required\n')
    return
  }
  const response = await apiFetch('/api/modes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: name, content: modeContent.value }),
  })
  const data = await response.json()
  if (!response.ok) {
    append('error', '\n[mode] ' + data.error + '\n')
    return
  }
  modeEditor.hidden = true
  await refreshModes(name)
  append('tool', '[mode] saved ' + name + '\n')
})
document.getElementById('deleteMode').addEventListener('click', async () => {
  const name = modeName.value.trim()
  if (name === '' || !window.confirm('Delete mode ' + name + '?')) return
  const response = await apiFetch('/api/modes/' + encodeURIComponent(name), { method: 'DELETE' })
  const data = await response.json()
  if (!response.ok) {
    append('error', '\n[mode] ' + data.error + '\n')
    return
  }
  modeEditor.hidden = true
  await refreshModes()
  append('tool', '[mode] deleted ' + name + '\n')
})

async function renderPluginPanel() {
  const response = await apiFetch('/api/plugins')
  const data = await response.json()
  if (!response.ok) {
    append('error', '\n[plugins] ' + data.error + '\n')
    return
  }
  pluginList.textContent = ''
  for (const plugin of data.plugins) {
    const row = document.createElement('div')
    row.className = 'pluginRow'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = plugin.name + (plugin.version ? ' @' + plugin.version : '')
    const status = document.createElement('span')
    status.className = 'status'
    status.textContent = plugin.status || (plugin.error ? 'failed' : 'loaded')
    row.append(name, status)
    if (plugin.status === 'disabled') {
      const enable = document.createElement('button')
      enable.type = 'button'
      enable.textContent = 'Enable'
      enable.addEventListener('click', () => { void pluginAction(plugin.name, 'enable') })
      row.append(enable)
    } else {
      const reload = document.createElement('button')
      reload.type = 'button'
      reload.textContent = 'Reload'
      reload.addEventListener('click', () => { void pluginAction(plugin.name, 'reload') })
      const disable = document.createElement('button')
      disable.type = 'button'
      disable.textContent = 'Disable'
      disable.addEventListener('click', () => { void pluginAction(plugin.name, 'disable') })
      row.append(reload, disable)
    }
    if (plugin.error) {
      const error = document.createElement('span')
      error.className = 'error'
      error.textContent = plugin.error
      row.append(error)
    }
    pluginList.append(row)
  }
}
async function pluginAction(name, action) {
  const response = await apiFetch('/api/plugins/' + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: name }),
  })
  const data = await response.json()
  if (!response.ok) {
    append('error', '\n[plugins] ' + data.error + '\n')
    return
  }
  await renderPluginPanel()
}
pluginsButton.addEventListener('click', async () => {
  pluginPanel.hidden = false
  await renderPluginPanel()
})
document.getElementById('closePlugins').addEventListener('click', () => {
  pluginPanel.hidden = true
})

async function openChildModeEditor(name) {
  childModeEditor.hidden = false
  editingChildMode = name
  childModeEditorTitle.textContent = 'Child mode: ' + name
  const response = await apiFetch('/api/modes/' + encodeURIComponent(name))
  const data = await response.json()
  if (!response.ok) {
    append('error', '\\n[child mode] ' + data.error + '\\n')
    return
  }
  childModeContent.value = data.content
  childModeContent.focus()
}

async function renderSubagents() {
  const [response, modesResponse, modeResponse] = await Promise.all([
    apiFetch('/api/subagents'),
    apiFetch('/api/modes'),
    apiFetch('/api/subagents/mode'),
  ])
  const data = await response.json()
  if (!response.ok) {
    append('error', '\n[subagents] ' + data.error + '\n')
    return
  }
  const modes = await modesResponse.json()
  const current = await modeResponse.json()
  childModeSelect.textContent = ''
  const none = document.createElement('option')
  none.value = ''
  none.textContent = '(none)'
  childModeSelect.append(none)
  if (modesResponse.ok) {
    for (const mode of modes.modes) {
      const option = document.createElement('option')
      option.value = mode.name
      option.textContent = mode.name
      childModeSelect.append(option)
    }
  }
  childModeSelect.value = modeResponse.ok && current.defaultPreset ? current.defaultPreset : ''
  subagentList.textContent = ''
  for (const agent of data.subagents) {
    const row = document.createElement('div')
    row.className = 'pluginRow'
    const name = document.createElement('span')
    name.className = 'name'
    name.textContent = agent.name + ' (depth ' + agent.depth + ')' + (agent.preset ? ' [' + agent.preset + ']' : ' [default mode]')
    const id = document.createElement('span')
    id.textContent = agent.childId
    const stop = document.createElement('button')
    stop.type = 'button'
    stop.textContent = 'Stop'
    stop.addEventListener('click', () => { void stopSubagent(agent.childId) })
    row.append(name, id)
    if (agent.preset) {
      const edit = document.createElement('button')
      edit.type = 'button'
      edit.textContent = 'Edit mode'
      edit.addEventListener('click', () => { void openChildModeEditor(agent.preset) })
      row.append(edit)
    }
    row.append(stop)
    subagentList.append(row)
  }
}
async function stopSubagent(childId) {
  const response = await apiFetch('/api/subagents/stop', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ childId: childId }),
  })
  const data = await response.json()
  if (!response.ok) {
    append('error', '\n[subagents] ' + data.error + '\n')
    return
  }
  await renderSubagents()
}
subagentsButton.addEventListener('click', async () => {
  subagentPanel.hidden = false
  await renderSubagents()
})
saveChildMode.addEventListener('click', async () => {
  const preset = childModeSelect.value
  const response = await apiFetch('/api/subagents/mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(preset.length === 0 ? {} : { preset: preset }),
  })
  const data = await response.json()
  if (!response.ok) {
    append('error', '\n[subagents] ' + data.error + '\n')
    return
  }
  append('tool', '\n[child mode] saved: ' + (preset.length === 0 ? '(none)' : preset) + '\n')
  await renderSubagents()
})
document.getElementById('saveChildModeContent').addEventListener('click', async () => {
  if (editingChildMode === '') return
  const response = await apiFetch('/api/modes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: editingChildMode, content: childModeContent.value }),
  })
  const data = await response.json()
  if (!response.ok) {
    append('error', '\\n[child mode] ' + data.error + '\\n')
    return
  }
  childModeEditor.hidden = true
  await renderSubagents()
  append('tool', '[child mode] saved ' + editingChildMode + '\\n')
})
document.getElementById('cancelChildModeContent').addEventListener('click', () => {
  childModeEditor.hidden = true
})
document.getElementById('closeSubagents').addEventListener('click', () => {
  subagentPanel.hidden = true
})
void refreshCurrent()
void refreshModes()
void refreshPlugins()
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) form.requestSubmit()
})
input.focus()
