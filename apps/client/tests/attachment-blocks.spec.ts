/**
 * 图片附件页面侧的纯函数契约：待发送附件组装成 chat blocks、历史
 * `user/message` 的块还原成带 attachments 的运行。
 *
 * 不测浏览器上传/缩略图取字节；那两段由 apps/client 的 tsc 与页面验收覆盖。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  attachmentsFromBlocks,
  chatBlocksFromComposer,
  formatAttachmentBytes,
} from '@new-harness/client-ui-core/attachments'
import { LiveRunReducer, runsFromTurns } from '@new-harness/client-ui-core/harness-session'
import type { HistoryTurn } from '@new-harness/client-ui-core/harness-session'
import type { Attachment, FileAttachmentRef, ImageAttachmentRef } from '@new-harness/client-ui-core/types'

/** 一张测试用图片引用；sha 只需是 64 位小写十六进制。 */
const ref: ImageAttachmentRef = {
  id: 'a'.repeat(64),
  mediaType: 'image/png',
  size: 2048,
  sha256: 'a'.repeat(64),
  name: 'pixel.png',
}

/** 一份测试用文件引用；文件多一个必需的展示名。 */
const fileRef: FileAttachmentRef = {
  id: 'c'.repeat(64),
  mediaType: 'text/plain',
  size: 1024,
  sha256: 'c'.repeat(64),
  name: 'notes.txt',
}

/** 第二张图；用来确认多图顺序。 */
const second: ImageAttachmentRef = {
  id: 'b'.repeat(64),
  mediaType: 'image/webp',
  size: 4096,
  sha256: 'b'.repeat(64),
}

/** 构造一个带引用的图片附件。 */
function imageAttachment(imageRef: ImageAttachmentRef): Attachment {
  return {
    id: imageRef.id,
    name: imageRef.name ?? 'image',
    kind: 'image',
    size: formatAttachmentBytes(imageRef.size),
    ref: imageRef,
  }
}

test('1) 文本 + 已上传图片组装成 blocks，跳过没有引用的附件', () => {
  const blocks = chatBlocksFromComposer('看图', [
    imageAttachment(ref),
    { id: 'local', name: 'notes.txt', kind: 'file' },
    { id: 'fake-image', name: 'screenshot.png', kind: 'image' },
    imageAttachment(second),
  ])
  assert.deepEqual(blocks, [
    { type: 'text', text: '看图' },
    { type: 'image', attachment: ref },
    { type: 'image', attachment: second },
  ])
})

test('2) 没有图片时返回空数组；纯图片不生成空文本块', () => {
  assert.deepEqual(chatBlocksFromComposer('纯文本', []), [])
  assert.deepEqual(chatBlocksFromComposer('', [imageAttachment(ref)]), [
    { type: 'image', attachment: ref },
  ])
})

test('3) 历史 user/message 的 blocks 还原成页面附件', () => {
  const attachments = attachmentsFromBlocks([
    { type: 'text', text: '看图' },
    { type: 'image', attachment: ref },
    { type: 'image', attachment: { ...second, size: 0 } },
    // 旧的内联 base64 块没有可渲染的引用，直接跳过。
    { type: 'image', mediaType: 'image/png', data: 'AAAA' },
    'not-a-block',
  ])
  assert.deepEqual(attachments, [
    { id: ref.id, name: 'pixel.png', kind: 'image', size: '2 KB', ref },
    { id: second.id, name: 'bbbbbbbb', kind: 'image', size: '1 KB', ref: { ...second, size: 0 } },
  ])
})

test('4) runsFromTurns 把历史轮次的图片块映射到 user 消息的 attachments', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '看图',
    reply: '看到了',
    outcome: 'completed',
    events: [
      { seq: 0, time: 1_000, type: 'turn/start', data: { input: '看图' } },
      {
        seq: 1,
        time: 1_001,
        type: 'user/message',
        data: { content: '看图', blocks: [{ type: 'text', text: '看图' }, { type: 'image', attachment: ref }] },
      },
      { seq: 2, time: 1_002, type: 'assistant/message', data: { content: '看到了' } },
      { seq: 3, time: 1_003, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
    ],
  }
  const [run] = runsFromTurns('s-image', [turn], { now: 10_000 })
  assert.ok(run !== undefined)
  const user = run.items[0]
  assert.ok(user !== undefined && user.kind === 'user')
  assert.equal(user.text, '看图')
  assert.deepEqual(user.attachments, [
    { id: ref.id, name: 'pixel.png', kind: 'image', size: '2 KB', ref },
  ])
})

test('5) 没有图片块的轮次不产生 attachments', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '纯文本',
    reply: '好',
    outcome: 'completed',
    events: [
      { seq: 0, time: 2_000, type: 'turn/start', data: { input: '纯文本' } },
      { seq: 1, time: 2_001, type: 'user/message', data: { content: '纯文本' } },
      { seq: 2, time: 2_002, type: 'assistant/message', data: { content: '好' } },
    ],
  }
  const [run] = runsFromTurns('s-text', [turn])
  assert.ok(run !== undefined)
  const user = run.items[0]
  assert.ok(user !== undefined && user.kind === 'user')
  assert.equal(user.attachments, undefined)
})

test('6) 文本 + 已上传文件组装成 file block；无引用的本地文件跳过', () => {
  const fileAttachment: Attachment = {
    id: fileRef.id,
    name: 'notes.txt',
    kind: 'file',
    size: formatAttachmentBytes(fileRef.size),
    fileRef,
  }
  const blocks = chatBlocksFromComposer('看文件', [
    fileAttachment,
    imageAttachment(ref),
    { id: 'local', name: 'local.txt', kind: 'file' },
  ])
  assert.deepEqual(blocks, [
    { type: 'text', text: '看文件' },
    { type: 'file', attachment: fileRef },
    { type: 'image', attachment: ref },
  ])
  assert.deepEqual(chatBlocksFromComposer('', [fileAttachment]), [
    { type: 'file', attachment: fileRef },
  ])
})

test('7) 历史 file 块还原成可下载的文件附件；坏引用跳过', () => {
  const attachments = attachmentsFromBlocks([
    { type: 'file', attachment: fileRef },
    { type: 'file', attachment: { ...fileRef, name: '' } },
    { type: 'file', attachment: { ...fileRef, sha256: 'zz' } },
    { type: 'file' },
  ])
  assert.deepEqual(attachments, [
    { id: fileRef.id, name: 'notes.txt', kind: 'file', size: '1 KB', fileRef },
  ])
})

test('8) runsFromTurns 把历史轮次的文件块映射到 user 消息的 attachments', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '看文件',
    reply: '看过了',
    outcome: 'completed',
    events: [
      { seq: 0, time: 3_000, type: 'turn/start', data: { input: '看文件' } },
      {
        seq: 1,
        time: 3_001,
        type: 'user/message',
        data: {
          content: '看文件',
          blocks: [{ type: 'text', text: '看文件' }, { type: 'file', attachment: fileRef }],
        },
      },
      { seq: 2, time: 3_002, type: 'assistant/message', data: { content: '看过了' } },
      { seq: 3, time: 3_003, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
    ],
  }
  const [run] = runsFromTurns('s-file', [turn], { now: 10_000 })
  assert.ok(run !== undefined)
  const user = run.items[0]
  assert.ok(user !== undefined && user.kind === 'user')
  assert.deepEqual(user.attachments, [
    { id: fileRef.id, name: 'notes.txt', kind: 'file', size: '1 KB', fileRef },
  ])
})

test('9) 历史 assistant/message 的图片块还原到助手气泡的 attachments', () => {
  const turn: HistoryTurn = {
    turn: 1,
    input: '画一张',
    reply: '图来了',
    outcome: 'completed',
    events: [
      { seq: 0, time: 4_000, type: 'turn/start', data: { input: '画一张' } },
      { seq: 1, time: 4_001, type: 'user/message', data: { content: '画一张' } },
      {
        seq: 2,
        time: 4_002,
        type: 'assistant/message',
        data: {
          content: '图来了',
          blocks: [{ type: 'text', text: '图来了' }, { type: 'image', attachment: ref }],
        },
      },
      { seq: 3, time: 4_003, type: 'turn/end', data: { steps: 1, outcome: 'completed' } },
    ],
  }
  const [run] = runsFromTurns('s-assistant-image', [turn], { now: 10_000 })
  assert.ok(run !== undefined)
  const assistant = run.items.find((item) => item.kind === 'assistant')
  assert.ok(assistant !== undefined && assistant.kind === 'assistant')
  assert.equal(assistant.text, '图来了')
  assert.deepEqual(assistant.attachments, [
    { id: ref.id, name: 'pixel.png', kind: 'image', size: '2 KB', ref },
  ])
})

test('10) 实时 assistant-attachments 事件挂到当前助手气泡；只有图片时新建气泡', () => {
  const reducer = new LiveRunReducer({ scope: 'live', prompt: '画一张', time: 1 })
  const first: Attachment = { id: ref.id, name: 'pixel.png', kind: 'image', size: '2 KB', ref }

  // 没有正文、先到图片：新建一个空正文的助手气泡，不丢图片。
  reducer.apply([{ type: 'assistant-attachments', attachments: [first] }])
  const created = reducer.run.items.at(-1)
  assert.ok(created !== undefined && created.kind === 'assistant')
  assert.equal(created.text, '')
  assert.deepEqual(created.attachments, [first])

  // 后续文本继续写进同一个气泡，再到的图片追加而不是覆盖。
  const second: Attachment = { ...first, id: 'b'.repeat(64), ref: { ...ref, id: 'b'.repeat(64), sha256: 'b'.repeat(64) } }
  reducer.apply([
    { type: 'text-delta', text: '看图' },
    { type: 'assistant-attachments', attachments: [second] },
  ])
  const same = reducer.run.items.at(-1)
  assert.ok(same !== undefined && same.kind === 'assistant')
  assert.equal(same.text, '看图')
  assert.deepEqual(same.attachments?.map((attachment) => attachment.id), [ref.id, 'b'.repeat(64)])
})
