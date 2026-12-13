/**
 * 灵感集落盘：把想法追加到 `<home>/notes/ideas.jsonl`，一条一行。
 *
 * 每次写入都是「读全部 → 追加 → 整份重写到临时文件 → 原子 rename」。提交点是
 * rename：要么整份新文件，要么旧文件，不会留下半行。读取遇到坏行时直接抛错
 * ——但不做兜底把坏行丢掉伪装成功，坏文件要让人看见。
 *
 * @module @new-harness/hostd/notes
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { NoteEntry, NotesPayload } from '@new-harness/host-api'

/** 灵感集相对 home 的路径。 */
const NOTES_FILE = join('notes', 'ideas.jsonl')

/**
 * 拼出灵感集文件的绝对路径。
 *
 * @param home - 宿主 home 的绝对路径。
 * @returns 文件绝对路径。
 */
function noteFile(home: string): string {
  return join(home, NOTES_FILE)
}

/**
 * 读取灵感集。文件不存在时返回空集——这是「还没有想法」的真实状态，不是兜底。
 *
 * @param home - 宿主 home 的绝对路径。
 * @returns 完整载荷。
 */
export async function readNotes(home: string): Promise<NotesPayload> {
  let text: string
  try {
    text = await readFile(noteFile(home), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { schemaVersion: 1, notes: [] }
    }
    throw error
  }
  const notes: NoteEntry[] = []
  for (const [index, line] of text.split('\n').entries()) {
    if (line === '') continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      throw new Error(`ideas.jsonl 第 ${index + 1} 行不是合法 JSON`)
    }
    if (typeof entry !== 'object' || entry === null
      || typeof (entry as NoteEntry).text !== 'string'
      || typeof (entry as NoteEntry).at !== 'string') {
      throw new Error(`ideas.jsonl 第 ${index + 1} 行缺少 text 或 at`)
    }
    notes.push(entry as NoteEntry)
  }
  return { schemaVersion: 1, notes }
}

/**
 * 追加一条灵感并整份原子重写。
 *
 * @param home - 宿主 home 的绝对路径。
 * @param text - 灵感正文（调用方已校验非空）。
 * @returns 追加后的完整载荷。
 */
export async function addNote(home: string, text: string): Promise<NotesPayload> {
  const current = await readNotes(home)
  const entry: NoteEntry = { text, at: new Date().toISOString() }
  const notes = [...current.notes, entry]
  const target = noteFile(home)
  await mkdir(dirname(target), { recursive: true })
  const body = notes.map((note) => JSON.stringify(note)).join('\n') + '\n'
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, body, 'utf8')
  await rename(temp, target)
  return { schemaVersion: 1, notes }
}
