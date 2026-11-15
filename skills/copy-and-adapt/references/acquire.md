# Acquire

这个模块回答：原文从哪来，怎么只拿需要的那一份。

## 顺序

1. 项目里已经有 → 用 `rg` 定位，读那一段，不要凭记忆重写
2. 已经装的依赖里有 → 去 `node_modules` 读源码学写法，但别把它抄进 `src`
3. 官方 registry 有 → 走 `shadcn@latest add`、包安装，源码直接落进项目
4. 公开仓库有 → 用 grep.app 搜片段，或 sparse checkout 单个目录
5. 都没有 → 用户给的 URL 或附件，先落盘再读

前三条能覆盖大部分情况。第四、五条才需要真的去外面拿。

## 公开仓库只取一个目录

整个仓 clone 下来是浪费，我用 sparse checkout：

```powershell
git clone --depth 1 --filter=blob:none --sparse https://github.com/owner/repo tmp/ref/repo
git -C tmp/ref/repo sparse-checkout set src/components/calendar
```

只要一个文件时，`Invoke-WebRequest` 打 raw 地址更省事：

```powershell
Invoke-WebRequest -Uri "https://raw.githubusercontent.com/owner/repo/main/src/x.ts" -OutFile "tmp/ref/x.ts"
```

本机到 raw.githubusercontent 不一定通，失败就退回 sparse checkout 或让用户给文件。

## 跨仓搜片段

grep.app MCP 能在一百多万个公开仓库里按正则搜。它的用处是「看别人怎么处理这个边界」，不是「找一份能直接用的实现」。

拿到的是片段加上仓库和行号，接下来该点进去拿整文件，而不是让我照着片段补全。

同类还有本地索引：`codebase-memory` 已经给本项目建过图，搜符号和调用链比读文件便宜。

## 组件库

shadcn 的模型本身就是复制源码到项目再改，不是运行时依赖。`npx shadcn@latest add <name>` 落进 `components/ui/`，之后就是普通源码，随便改。

其他 registry 配在 `components.json` 的 `registries` 里，别只认官方那一个。

## 不要

- 为了一个文件 clone 整个仓
- 读完整文件只改三行（超过几百行的文件，先定位再读）
- 把 `tmp/ref/` 里的对照代码留在仓库里
- 从 `node_modules` 里复制代码到 `src`（依赖升级后两份就漂了）
