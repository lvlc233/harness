---
description: "字符串与数字的类型层品牌：`Branded`、`BrandedNumber`、`brandString()` 与 `brandNumber()`，没有服务、没有运行时状态、没有依赖。"
kind: "package-reference"
---

# @new-harness/brand

[English](README.md) | 中文

## 概述

`@new-harness/brand` 让结构相同的值在类型层面不可互换：record id 不能当 call id 用，tick 计数不能当价格用。它导出两个类型 `Branded<B>`、`BrandedNumber<B>`，以及两个构造函数 `brandString<T>()`、`brandNumber<T>()`——两者都不包装任何东西：运行时拿到的就是传进去的那个字符串或数字。本包没有服务、不绑定 context、没有运行时状态、没有依赖。品牌只存在于类型系统里，值仍是原来的原语，因此处理原语的代码照常工作。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

没有什么要挂载的：本包不提供服务，也不提供 context key，消费方直接 import 构造函数与类型；唯一的导出入口是 `./src/index.ts`。

### 为字符串打品牌

拥有该领域值的包声明别名并导出它；构造函数只负责把一个普通字符串变成那个类型。

```text
import { brandString } from '@new-harness/brand'
import type { Branded } from '@new-harness/brand'

type AccountId = Branded<'AccountId'>

const id: AccountId = brandString<AccountId>('acc-1')
id === 'acc-1'        // true: nothing is wrapped
typeof id             // 'string'

const bare: AccountId = 'acc-2' // type error: a bare string is not an AccountId
```

`brandString()` 接受 `string | T`，所以已经带品牌的值可以原样再传进来。

### 为数字打品牌

```text
import { brandNumber } from '@new-harness/brand'
import type { BrandedNumber } from '@new-harness/brand'

type Tick = BrandedNumber<'Tick'>

const tick: Tick = brandNumber<Tick>(42)
tick === 42                        // true
brandNumber<Tick>(tick) === tick   // already-branded values pass through
```

### 归属：谁声明品牌

本包不拥有任何领域值。每个拥有方从 `Branded` 声明自己的别名，并在原始字符串进入领域的那一点调用构造函数——`@new-harness/record` 声明 `RecordId` 与 `CallId`，`@new-harness/agent` 声明 `AgentId`。目前品牌字符串与别名同名（`Branded<'RecordId'>`），这让 id 类型在编辑器提示与错误消息里可读。

在两个不相干的包里声明同一个品牌字符串，会把本包消除掉的混淆重新造出来：两个 `Branded<'UserId'>` 声明是同一个类型，所以领域边界要靠命名画出来，而不是靠模块。

### 品牌到哪里为止

构造函数不做校验。`brandString<AccountId>('')` 能编译通过，也没有任何东西检查这个字符串来自 account 系统。品牌是拥有方对来源的声明；执行它是拥有方的事。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节讲本包如何实现上面的行为；可观察的约定已写在[使用本包](#use-this-package)里。

### 设计理念

机制是在原语上挂一个幻影属性。`src/index.ts` 声明一个环境符号，并把它交叉进原语：

```text
type Branded<B extends string>       = string & { readonly [BRAND]: B }
type BrandedNumber<B extends string> = number & { readonly [BRAND]: B }
```

`declare const BRAND: unique symbol` 不生成任何 JavaScript。没有东西导出它、没有东西给它赋值、也没有任何值能在它名下带一个属性，因此这个属性不可构造，取得该类型的唯一途径就是构造函数。这就是品牌成为名义类型、而值仍是原语的原因。

### 构造函数就是恒等函数

两个构造函数都只是一次类型断言：

```text
brandString<T>(value) { return value as T }
brandNumber<T>(value) { return value as T }
```

输入与输出是同一个引用、同一个长度、同一个数值精度。没有解析、没有去空白、没有冻结、没有克隆、没有分配。品牌不给值增加什么，也不拿走什么；运行时它不可见。

### 不变量

- 带品牌的值永远是构造它的那个原语；没有包装对象需要拆。
- 不涉及任何全局物：没有注册表、没有符号表、没有第二份导入能与之分歧的状态。
- 类型在 emit 后消失，因此没有任何运行时检查能回答一个值是否带品牌。
- 打品牌是单向的：`brandString()` 与 `brandNumber()` 只负责打，都不剥离品牌，四个导出没有一个做校验。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | `Branded`、`BrandedNumber`、`brandString`、`brandNumber`，以及模块私有的 `BRAND` 符号 |
| [`tests/brand.spec.ts`](tests/brand.spec.ts) | 四条契约：字符串恒等、数字恒等、重复打品牌、跨品牌拒绝 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

公开面就是四个导出；上面的约定不够用时读下面这些。

- [`src/index.ts`](src/index.ts)——35 行，没有 import；整个包就是类型声明加两次断言。
- [`tests/brand.spec.ts`](tests/brand.spec.ts)——运行时断言，加上两行守住名义区分的 `@ts-expect-error`。类型错误由 `npm run check` 把关，不是测试运行时报的。
- [DSH 参考实现](../../../../deepseek-harness/packages/util/brand/README.md)——参考实现里的对应包。

-----

<a id="model-experience"></a>
## 模型体验

本包没有模型路径。它只能在某个值进入模型路径之前改变它的类型。

### 模型看到什么

什么也没有。带品牌的值就是提供方会序列化的那个原语；品牌在任何消息被构造之前就已经擦除。本包不往消息、提示词或工具声明里加任何字段。

### Token 影响

没有。打品牌不增加字符、不增加包装、不增加元数据；字符串保持拥有方给它的长度，数字保持它的值。

### KV Cache 影响

没有。这里不碰提示词前缀、不碰消息数组、不碰请求。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

这些是当前类型约定本身的约束，不是任务积压。

- **品牌是断言，不是检查。** `brandString<AccountId>(input)` 接受任何字符串；没有东西校验来源，校验归拥有方。
- **没有运行时标记。** 品牌被擦除，所以 `typeof`、相等比较与 `JSON.stringify` 只看得到原语，也没有函数能回答「这个值带品牌吗」。
- **只有字符串与数字。** 没有带品牌的 boolean、对象或 symbol；对象形状的 id 得在里层带一个品牌字符串。
- **不生成任何东西。** 本包从不铸造 id；`record-<n>` 这类分配归拥有它的服务。
- **没有解析，也没有格式化。** 没有转回原始形态的转换器，也没有格式检查；品牌不说明这个字符串长什么样。
- **品牌身份跟随声明位置。** 两份安装各自声明自己的 `BRAND` 符号，因此对着第二份声明出来的别名是另一个类型，尽管运行时值仍然相等。

<a id="dev-note"></a>
## 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

- `npm run check`——TypeScript 加导出 JSDoc 门禁；这四个导出和 `packages/**/src` 下其他导出一样，都写了 `@param`/`@returns`。
- `npm test`——跑 `tsx --test "packages/**/tests/*.spec.ts"`；本包四条测试在运行时断言恒等与重复打品牌。
- `package.json` 里没有 `dependencies`，也没有 `peerDependencies`；唯一的导出是 `./src/index.ts`，没有构建步骤。

本包被刻意写成仓库里最小的一个。如果消费方伸手要运行时助手——校验、注册表、格式化——答案通常是让拥有方自己做，因为一个共享的品牌运行时本身就会变成所有领域之间的耦合点。

</details>
