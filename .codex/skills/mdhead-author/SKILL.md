---
mdhead: 1
kind: skill
name: mdhead-author
description: 用户想自造一套 YAML 头协议时用——要什么键、怎么分桶、怎么检索、agent 怎么知道。我是创建器，落成一个 <名字>-yaml协议 包并注册，不负责给单个文档加头。
tag: [协议, 创作]
needs: [tool:python]
provides: [protocol:mdhead-authoring]
---

# mdhead-author 创建器

我是创建器：用户一句「按阶段和交付状态分桶」，我起名字、定键和含义，落成一个协议包，注册完告诉用户包在哪。

给单个文档加头不算造协议，走 `stamp.py`；别拿这个 skill 去做那件事。

## 先问三件事

- 这批文档按什么分桶，桶名叫什么。
- 除了桶，还要不要按阶段、交付状态这类单值字段筛。
- 只给新文档用，还是要套到已有的 md 上。

## 包长这样

```
~/.dsh/skills/<名字>-yaml协议/
  profile.yaml   键表
  SKILL.md       注入文本，agent 加载后知道每个键什么意思
```

名字我起：取那句话里最核心的词（2–6 字），后面固定接 `-yaml协议`；用户给了名字就照用。名字里不能有空格和斜杠。写进这个目录就是注册，没有第二份文件。

## 步骤

1. 写 `profile.yaml`：

```
profile: 阶段交付
keys:
  tag:
    type: list
    meaning: 桶分类，一个文件可以落进多个桶
    values: [阶段, 交付]
  x-阶段:
    type: string
    meaning: 这个文件写到哪一步
    search: eq
```

`type` 只认 list / string / bool / int / any，含义一行。

2. 生成注入，用刚写的 profile（命令会自动带上 `--profile`）：

```
python "G:\work\dsh\mdhead\reader.py" explain --profile "C:\Users\李孝在\.dsh\skills\<名字>-yaml协议\profile.yaml"
```

3. 套模板 `mdhead/skills/protocol/SKILL.md.tmpl`，四个占位：

- `{{NAME}}` —— 目录名，`<名字>-yaml协议`
- `{{TOPIC}}` —— 名字本身，去掉 `-yaml协议`
- `{{PROFILE}}` —— profile.yaml 的绝对路径
- `{{EXPLAIN}}` —— 第 2 步的输出，整段原样放进去

4. 写到同一个目录的 `SKILL.md`。

5. `python "G:\work\dsh\mdhead\reader.py" check "<包>" --profile "<包>\profile.yaml"`，0 error 才算完。

反例：手抄键名和桶名。explain 的输出是唯一来源，漏一个键，agent 就不知道那个桶。

## 改已有协议

改包里的 `profile.yaml`，重跑第 2–5 步；注入段整段替换，别局部改。

## 旧文件

- 只给新文档用：profile 定完就结束，旧文件没有这些键，reader 照常读，`check` 不报错。
- 要套到旧文件：那要改文件，属于用协议，一次一批，改完 `check`，别一次改满库。

反例：新键一加就要求旧文件补齐。补齐那天没人记得哪些是补的、哪些是原本空的，桶就废了。

## 边界

- 我产出协议与注入，不写业务正文。
- profile 改了却没重生成注入，是这套东西最容易漏的一步。
- 桶不是装饰：每多一个桶，检索就多一个维度，也更难记住。想不清就先开一个。
