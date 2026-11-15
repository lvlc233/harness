---
name: inkweave
description: 在 Obsidian 中使用 Inkweave 创建内嵌或可复用的 React/JSX/TSX 交互组件。
---

# Inkweave

用 React / JSX 为 Obsidian 笔记创建交互组件。

## 默认：内嵌在笔记中

一次性组件直接写在 Markdown 的 `inkweave` 代码块中：

````markdown
```inkweave
// inkweave:id=counter
import React, { useState } from 'react';

export default function Counter() {
  const [count, setCount] = useState(0);
  return <button onClick={() => setCount(n => n + 1)}>计数：{count}</button>;
}
```
````

## 需要复用时

把组件放到 `.inkweave/components/<组件ID>.tsx`，并通过 `@inkweave/<组件ID>` 导入：

```tsx
import MetricCard from '@inkweave/metric-card';

export default function Dashboard() {
  return <MetricCard title="文档数量" value={24} />;
}
```

## 约定

- 每个内嵌组件使用唯一的 `inkweave:id`，并默认导出 React 组件。
- 组件需要复用时再拆分；简单组件不必创建额外文件。
- 可复用组件使用 props 接收变化的数据。
- 本地模块可使用 `.tsx`、`.ts`、`.jsx`、`.js` 和 `.css`。
- 保持实现直接清晰，优先使用 React、JavaScript 和 CSS；不要默认依赖任意 npm 包。
- 修改现有笔记时，保留周围的 Markdown 内容。
