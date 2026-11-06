import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const source = 'G:/work/harness/.local/ui-mock/runs/439b8e89-e486-4a5b-bdae-832f37be0285.json';
const run = JSON.parse(await readFile(source, 'utf8'));
const id = randomUUID();
run.id = id;
run.boxId = randomUUID();
run.prompt = '给我一个带标题、列表和代码块的结果';
run.status = 'completed';
run.createdAt = Date.now() - 5000;
run.updatedAt = Date.now();
run.title = undefined;
for (const message of run.transcript) {
  if (message.role === 'user') message.content = '给我一个带标题、列表和代码块的结果';
}
const last = [...run.transcript].reverse().find((m) => m.role === 'assistant');
last.content = [
  '## 结果',
  '',
  '命令跑完了，输出在下面。',
  '',
  '- 第一项：`OPENROUTER_OK`',
  '- 第二项：**已写入**',
  '',
  '```text',
  'HARNESS_MOCK_OK',
  'second line',
  '```',
  '',
  '> 引用一句：审批不是阻碍。',
  '',
  '[参考文档](https://example.com/docs)',
].join('\n');
await writeFile(`G:/work/harness/.local/ui-mock/runs/${id}.json`, JSON.stringify(run, null, 2), 'utf8');
console.log(id);
