# New Harness

核心体验是不同 agent 模式之间的切换：在我们的 harness 里快速构建不同的体验，而不是快速构建不同的 harness。


- 构成：[docs/项目工程架构开发.md](docs/项目工程架构开发.md)
- 哲学：[docs/Philosophy.md](docs/Philosophy.md)

## 运行 CLI

```sh
npm install
$env:DEEPSEEK_API_KEY = "..."   # PowerShell；bash 用 export
npm run chat
```

常用选项：

```sh
npm run chat -- --resume
npm run chat -- --session my-session
npm run chat -- --cwd ./project --home ./.harness
```

会话写在 `--home` 指定目录的 `sessions/<id>.jsonl`；默认是当前目录下的 `.harness`。

## 运行 Web

```sh
npm run web
```

打开打印出的地址；`--port`、`--cwd`、`--home`、`--preset` 与 CLI 同名选项一致。默认只绑定 `127.0.0.1`，shell 命令默认拒绝，`--yes` 才允许。





`old/` 是迁移前的完整副本，不参与编译，也不要改。

## 一次性运行

```sh
npm run chat -- run "explain the build" --json
```

## 程序化调用

```ts
import { createClient } from '@new-harness/sdk'

const client = await createClient({ onEvent: (event) => {
  if (event.type === 'delta') process.stdout.write(event.text)
} })
const answer = await client.run('hello')
await client.close()
```
