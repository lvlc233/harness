/**
 * 技能的契约测试：front matter、目录名回退、正文、工具列表/加载与未知技能。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import ToolRegistry from '@new-harness/tools'
import { loadSkills, mountSkillTools } from '../src/index.ts'

/**
 * 建一个技能目录。
 * @returns 技能根目录。
 */
async function skillsDir() {
  const dir = await mkdtemp(join(tmpdir(), 'harness-skills-'))
  await mkdir(join(dir, 'alpha'))
  await writeFile(join(dir, 'alpha', 'SKILL.md'), [
    '---',
    'name: alpha-skill',
    'description: Alpha description',
    '---',
    '',
    '# Alpha body',
    'Do the thing.',
    '',
  ].join('\n'), 'utf8')
  await mkdir(join(dir, 'beta'))
  await writeFile(join(dir, 'beta', 'SKILL.md'), '# Beta\n\nBeta first line.\n', 'utf8')
  return dir
}

test('1) 加载技能：front matter、目录名回退与正文', async () => {
  const dir = await skillsDir()
  const skills = await loadSkills(dir)
  assert.deepEqual(skills.map((skill) => skill.name), ['alpha-skill', 'beta'])
  assert.equal(skills[0]?.description, 'Alpha description')
  assert.match(skills[0]?.content ?? '', /# Alpha body/)
  assert.doesNotMatch(skills[0]?.content ?? '', /description:/)
  assert.equal(skills[1]?.description, '# Beta')
})

test('2) 目录不存在时返回空数组', async () => {
  assert.deepEqual(await loadSkills(join(tmpdir(), 'missing-skills-dir')), [])
})

test('3) skill_list 与 skill_load 工具', async () => {
  const dir = await skillsDir()
  const skills = await loadSkills(dir)
  const ctx = new Context()
  await ctx.use(ToolRegistry)
  mountSkillTools(ctx, skills)
  const run = async (name: string, input: unknown) => {
    const execution = await ctx.tools.execute([
      { callId: 'c1', name, arguments: JSON.stringify(input) },
    ])
    return execution.results[0]!
  }

  const listed = await run('skill_list', {})
  assert.match(listed.content, /alpha-skill: Alpha description/)
  const loaded = await run('skill_load', { name: 'alpha-skill' })
  assert.match(loaded.content, /Do the thing/)
  const missing = await run('skill_load', { name: 'nope' })
  assert.equal(missing.isError, true)
  assert.match(missing.content, /unknown skill/)
  await ctx.fiber.dispose()
})
