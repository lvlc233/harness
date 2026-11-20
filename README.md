# New Harness

核心体验是不同 agent 模式之间的切换：在我们的 harness 里快速构建不同的体验，而不是快速构建不同的 harness。

- 构成：[docs/harness.md](docs/harness.md)
- 哲学：[docs/Philosophy.md](docs/Philosophy.md)
- 仓库归属：[docs/repository-boundary.md](docs/repository-boundary.md)

## 现在有什么

- `src/harness/assembly.ts` 装配：一串插件挂上、卸下、按名字交取能力。cordis 只在这个文件里出现。
- `src/providers/` 模型传输：三种线路协议、流式、用量、重试、额度观测。暂不在构建里。
- `src/tools/` 工具契约：声明与输入校验，以及三个文件工具。暂不在构建里。

providers 和 tools 还引用着已删掉的层，所以先从构建里拿出去、写在 `tsconfig` 的 `exclude` 里；把它们接回来是供应商和工具两步的事。

## 开发

```powershell
npm run check
npm test
```

`old/` 是迁移前的完整副本，不参与编译，也不要改。
