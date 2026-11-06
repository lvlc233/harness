import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const source = 'G:/work/harness/.local/ui-mock/runs/439b8e89-e486-4a5b-bdae-832f37be0285.json';
const run = JSON.parse(await readFile(source, 'utf8'));
const id = randomUUID();
run.id = id;
run.boxId = randomUUID();
run.prompt = '给我一张表和一个长路径';
run.status = 'completed';
run.createdAt = Date.now() - 5000;
run.updatedAt = Date.now();
run.title = undefined;
for (const message of run.transcript) {
  if (message.role === 'user') message.content = '给我一张表和一个长路径';
}
const last = [...run.transcript].reverse().find((m) => m.role === 'assistant');
last.content = [
  '## 结果',
  '',
  '| 项目 | 状态 | 路径 |',
  '| --- | --- | --- |',
  '| 构建 | 通过 | `G:\\work\\harness\\clients\\web\\public\\app.js` |',
  '| 测试 | 通过 | `src/domain/harness.ts` |',
  '',
  '长路径：G:\\work\\harness\\clients\\web\\public\\app.js 应该能在窄屏里折行。',
  '',
  '```js',
  'const answer = 42;',
  'console.log(answer);',
  '```',
].join('\n');
await writeFile(`G:/work/harness/.local/ui-mock/runs/${id}.json`, JSON.stringify(run, null, 2), 'utf8');
console.log(id);
