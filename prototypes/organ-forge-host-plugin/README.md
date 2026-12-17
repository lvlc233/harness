# organ-forge 宿主插件

给 Agent 工具 `forge_organ`。Agent 发现当前会话缺一个可复用的小界面时调用它，把界面造成候选 UI 插件；候选不安装，由用户在插件工坊试穿或丢弃。

## 工具

`forge_organ({ title, description?, body? })`，入参不接受其他字段。

- `title`：必填字符串，trim 后 1–80 个字符。
- `description` / `body`：可选字符串，原样进入卡片；省略对应段落就不画。
- 成功返回紧凑 JSON：`{ id, title, note: '候选已生成；在插件工坊里保留或丢弃' }`。
- 校验或写入失败返回 `{ content: 'forge_organ: ...', isError: true }`；写入失败的错误文本带真实原因和候选目录。

## 写入布局

候选写在 `<api.home>/ui-plugin-candidates/<id>/`，`id` 形如 `forge-<base36 时间戳>-<4位随机>`（小写字母数字和短横）。

- `package.json`：`name: '@local/<id>'`、`version: '1.0.0'`、`private: true`、`description`（未给说明时用标题），`newHarness.client` 声明 `platform: 'web'`、`rows: [{ id, slot: 'stage', title }]`、`external: ['react']`。
- `client.js`：ESM，默认导出 `apply(api)`，返回 `{ render: { [id]: render } }`；`render` 用 `api.h` 画纸白卡片，含标题、说明（给了才画）、正文（给了才画）与「由 Agent 现场生成」徽标。标题、说明、正文经 `JSON.stringify` 嵌成字符串常量，不拼 HTML。

先写 `client.js` 再写 `package.json`；写入失败时已经落下的文件不回收。

## 启用

插件清单是 `plugin.json`（入口 `index.mjs`，只申请 `forge_organ` 工具权限）。把本目录装到 `<home>/plugins/organ-forge/` 后由插件宿主加载。

## 手动验证

```powershell
node --check prototypes/organ-forge-host-plugin/index.mjs
node --check --input-type=module < <生成的 client.js>
```

生成后的 `client.js` 是 ESM，`node --check` 直接读 `.js` 会按 CommonJS 解析，需带 `--input-type=module` 或改成 `.mjs` 再查。
