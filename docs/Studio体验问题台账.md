# Studio 产品体验与功能问题台账

2026-12-30 · 当前基线：`feat/studio-product`。独立 UI 分支正在重设计；功能整改在 `feat/studio-maturity`。不直接改 main，不在真实用户数据上测试删除或调用付费模型。

状态定义：待复现 / 已确认（用户截图、源码或实测） / 修复中 / 已修复待验收 / 已验收。通过编译并不等于通过用户验收。每项记录具体行为、提交、测试结果，未验证不写完成。

## 用户亲自反馈（优先）

| ID | 用户观察与复现 | 验收标准 | 当前状态 / 负责 |
|---|---|---|---|
| UX-01 | 短用户消息「你好」气泡下方出现大块空白 | 短消息紧凑；长文、多行代码和附件布局不被裁剪；桌面/窄屏、浅/深色截图实测 | 已实测：短句 61×43.25px（原约 76×89），长/代码 7 行完整无裁切；UI checkpoint 7125d4a 本地提交；综合验收待继续 |
| UX-02 | 输入框中推理强度入口缺失或不明确 | 支持可调档位的真实模型提供清楚的入口和当前值；不支持/未知明确区分；切换档实际请求携带正确参数，默认与会话设置正确 | 隔离真实宿主验证高档位请求 reasoning_effort:high；无档位模型明确不支持、无虚假选项；UI checkpoint 7125d4a 本地提交；综合验收待继续 |
| UX-03 | 上传和模型选择已经可用，但控件摆放、组织、操作体验不成熟 | 作为一个完整的输入工作流设计；模型、强度、附件、发送/排队/调整互不冲突；键盘可达，窄屏不过度拥挤，实际功能不退化 | 已确认（截图），Gemini UI 修复中 |
| UX-04 | 「当前方式」把来源 ID、判定机制、组织方式等全部摊开，信息负担大 | 默认只表达当前方式、能力、选择/固定所需信息；主动展开才查看原始诊断；真实自动/固定状态不误导，实际切换有效 | 真实隔离环境默认 ModeInfo 640×424，开发者详情折叠；展开 640×775；对话/执行与固定/自动状态真实切换通过 |
| UX-05 | 已有会话打开后，输入 / 无法唤起能力/命令菜单 | 首页、发送过的闲置会话均能唤起、过滤、键盘确认/关闭；再输入有效；IME 不误触发；运行中限制透明；不破坏正常发送 | 隔离真实宿主已验收首页/旧会话 Esc→清空→再输、搜索文件、方向键 Enter 打开实际面板、再次唤起、中文 CDP composition；候选确认 Enter/运行中限制待核验 |
| FUNC-01 | 会话多时无法选择多条进行批量删除；仅清空全部，单条删除/重命名/固定后端占位 | 真实单条/多选删除、重命名、置顶，可刷新恢复；有明确数量与对象确认；阻止删运行中会话，服务端与 UI 一致；测试只使用合成会话 | 独立提交 004fff2；真实 hostd 删除 B/C、A 原字节保留、运行中 409、重启重命名/置顶持久；Chromium 多选删除及刷新通过 |

| FUNC-10 | 连续点击新建会话会产生大量空白无用历史（用户实际反馈） | 所有新建入口只进入空白草稿；连续点击十次、刷新不产生持久会话；第一次实际发送仅创建一个，防重复点击；不自动删除旧数据 | 真实 production Studio+临时 host Chromium：10次新建4→4；顶部/侧栏/斜杠不建空白；首次双击只建1条。已提交 f1fb62f |

| FUNC-11 | 用户点击清空全部会话直接失败；入口在会话管理外，不符合预期 | 复现原错误，查清 DELETE /api/sessions 实际响应；会话管理统一包含单删、批量、清空；合成会话清空后刷新核对，运行中/失败应清楚提示且保留记录，不碰用户数据 | 已提交 004fff2；实际宿主清空、运行中 409、重启通过；Chromium 同一会话管理区确认清空全部成功；断网删除失败保留 B 与原记录，联网重试成功 |

| UX-06 | 扩展页插件启用/停用使用锁图标，暗示锁定/权限而非开关 | 用可被理解的真实启停控件、明确状态及操作含义；点击真实 API，重载状态正确，失败反馈，不混淆 loaded 与 enabled | 真实合成插件验收：Space 停用→disabled，刷新保持；启用→loaded，刷新保持；failed 独立错误无虚假开关；本地 7125d4a |

| UX-07 | 用途区显示固定 Judge 路由，但用户已将工作方式切换/判定外置；实际运行版仍是旧页面 | 核对 DSH 与当前本机架构，原生配置仅承担实际通用职责，绝不重新硬编码 Judge；插件拥有自身配置；验证生产构建版本与源码一致 | 用户截图；本机最新 Settings 源码已删 Judge，运行截图仍有旧字段；已进入最新本机独立整合分支并联合验收核验 |
| UX-08 | 文件功能可用，但纯侧栏承载复杂插件与多文件工作不成熟 | 保留快速浏览，同时可将真实文件面切换为更完整/可调整工作区域，路径引用、树、预览和返回流程不退化；复杂插件复用适合其任务的容器，不做独立 demo | 真实原生 files-stage + dock 已实测：桌面保留选择/展开、路径引用焦点回 textarea；390×844 移动双页树/预览往返、Esc 回侧栏保留路径；15/15 QA、0 JS/API 错误；类型修整待最终提交 |

| UX-09 | 全局 UI 有大量 AI 式自我介绍、重复说明、技术实现文案。例如子代理空态还展示三秒轮询/离开停止；用户强调只是例子，不是穷举 | 全 Studio 原生页面逐一审查；默认只保留帮助理解状态、采取行动、必要决策限制与真正错误的文字；移除接口/轮询/实现/重复介绍，开发诊断按需查看，不丢真实功能，实图复核 | 已完成首页重复台账/装饰语、旧 Judge fallback 诊断、任务/子代理/轨迹/用量/行为特征文本减负；保留范围、费用、限制和真实错误，继续扩展/设置等面板及整体回归 |

| ID | 用户新增功能缺口 | 验收标准 | 状态 |
|---|---|---|---|
| FUNC-12 | OpenCode Go 显示 41 模型同时报告 model discovery superseded | 相同配置并发的实际 /models 与 /llm 请求共享发现；旧代次不覆盖新配置，真正失败可见；过时取消不误标为端点故障；并发配置写安全 | 当前本机 HEAD 独立代码副本已红测：合成 OpenCode 41 模型，并发 GET /api/models 与 /api/llm 复现完全相同错误；慢探测+PUT 改配亦复现，本地 c07020e（最新本机隔离副本）：真实并发两GET共享1次探测、改配一致、真实401保留；62项通过、tsc/JSDoc通过 |
| FUNC-13 | DeepSeek 明明有系统凭据却没模型；Anthropic 显示 Kimi URL | 显示实际协议适配器、有效端点、凭据来源和状态；区分未配置、宿主环境未继承、发现为空、真实错误；不读取/泄露私钥、不修改用户全局环境 | 已核实本机 env presence 与宿主截图不一致；系统 ANTHROPIC_BASE_URL 指向 Kimi。启动链继承 process.env，复用已有健康宿主，启动后环境变更不会自动注入；另外发现独立兼容端点无显式凭据时旧适配器可能误继承全局 key（仅源码风险，无实际泄漏证据），真实合成红绿：独立端点旧版会借测试全局 dummy key 进行 GET/POST，新版无显式凭据零HTTP、调用 MISSING_CREDENTIAL；显式自身 env 仅带自身 dummy key；/api/llm 凭据来源、环境地址、真实空目录、文件优先级、无明文均通过；本地 5375c8b；真实 Chromium 5行验证41模型无误报、401保留旧模型、DeepSeek host env有值、Anthropic环境地址无key、OpenAI确为空；146 provider/core/API +13 host测试通过、tsc/JSDoc/production build通过；本机未发布源码不推远端，待整合 |
| FUNC-14 | 设置中宿主 cwd/home/profile/bundles 全只读，不能管理实际工作区/实例/能力 | 区分工作区操作和诊断；Profile 能力名称、详情、有效参数、依赖、实际启停/保存/生效反馈；用真实 schema 与宿主契约，不伪造宿主切换 | 原生能力组装 sheet + 真实宿主预览/校验/原子写入/重建通过：停用 memory 后下一轮实际工具表无 memory_list，重启仍停用；独立远端 1a1c18e，真实 hostd、React DOM、TS/JSDoc 和生产构建通过；Studio 像素级待验收，已适配最新本机 21243780，13项定向+check/build；待整合；任意 workspace 切换尚无 supervisor 契约。DSH plugin-manager 实际设计为侧栏管理 profile 组合，设置页只读；区分保存的 enabled 与加载状态、配置影响整个 profile，HMR或重启，meta 本地化，保留与组合包不同项；作为真实设计对照，不照搬 |
| FUNC-15 | 插件列表只有名称/声明/启停，缺少详情与参数配置 | 插件自己的配置契约/Schema、真实读取校验保存、明确生效范围与依赖，无参数不虚构；合成插件持久验证 | 源码确认 PluginManifest 严拒未知字段、PluginApi 无参数配置/传入契约；新增可选 configSchema（布尔/数值/枚举）与冻结 api.config，独立持久文件；真实 hostd 合成工具默认3→改7，合法重启保留；无声明/越界/非法项/旧 revision/跨站/运行中拒绝，故意 apply 抛错回滚且工具仍7，manifest 与 lock 原字节不变；远端 8fb6758b；真实 React DOM 表单事件→实际宿主读回值8及 profile停用成功；12项专项+TS/JSDoc/生产构建过；未做像素截图，已适配最新本机 21243780，13项定向+check/build；待整合 |

## 日常开发链路审查

| ID | 场景/缺口 | 验收标准 | 当前状态 |
|---|---|---|---|
| FUNC-02 | 未发送文字、附件和引用是全局 composer 状态；切另一个会话仍带着，刷新不保存 | A/B/空白草稿相互隔离，切换及刷新后正确恢复，异步上传、延迟回执不得跨会话污染 | 真实 Chromium A/B/工作区独立、刷新恢复；CDP 延迟真实附件响应切到 B 后只归原 A，刷新 A 文字和附件均恢复。已提交 f1fb62f |
| FUNC-03 | 正在进行/待批准/已完成任务主要在各会话内；跨会话/客户端无全局可靠总览 | 宿主级真实活动快照与刷新恢复；一键跳原会话、状态及成果；不能用本地猜测代替真实状态 | 基于最新本机 314d521 独立分支进行真实宿主会话活动投影；agent phase / owner jobs / task store / ApprovalBroker.pending 已有底座，SSE 断开现为取消不冒充离线工作；参考 Dot 的进度与待人介入入口，正在实装。最新基线实际红测：当前 agent 忙时 POST /api/session 一律409，虽 SessionHost 可保留两个真实运行；已修复并由真实 Chrome 两独立 context 验证：重载见真实待审批/运行/失败/待开始/未结算，浏览不增模型调用(4→4)，审批仅原会话生效、点击回原会话且别处继续运行、轮完但后台job存活仍进行中、宿主重启状态准确；最新本机独立 77dc2f89 已提交；Windows 73/73 聚焦、check/build、Chrome真实双context路径，宿主重启通过；联合整合 f4ef37ad：22/22 API、36/36 客户端、6/6 额外并发，Chrome双context通过 |
| FUNC-04 | 文件仅可读预览；成果没有可审查的 diff、定位反馈、接受/拒绝闭环 | 实际 Git diff / 版本对应会话；用户逐文件审查和定位反馈；接受/拒绝不得虚假承诺撤销 | 本轮独立本地78c4c6f45（基f4a50e6a）：原生宽改动审阅、真实 staged/unstaged/untracked、逐行意见进入捕获会话原草稿且不自动发送，过时diff阻断；真实合成Git+host+Chrome验证已有人工与Agent新增、行反馈实际模型wire、跨会话、只读status不变、390px；二进制/大文件明示边界。无可信自动session baseline，不区分作者；验收/拒绝/撤销仍待可信归因设计；已联合验收 ba81ad76 |
| FUNC-05 | 运行中 queue/steer 仅传文本；附件保留输入框 | 确认态准确显示将发送的附件与引用；文本及材料一起排队，若暂不支持明确阻止错误发送 | 本轮自主维护已启动：实际最新本机源码确认 Composer queue/steer 仅发送 text；独立真实 host 红：实际上传PNG/TXT后旧 /api/session/queue 200却无材料；绿15/15，队列/record/模型wire保留文件名与原图片字节，伪路径拒绝，取消释放临时保留、免同进程GC，steer携带材料明确400。本地独立 be4b935：37/37关联回归、check/build、实际Studio Chromium上传排队、禁止带附件steer、失败保留、取消、跨会话、wire均过；主动发现后台队列历史不同步并修正，自动同步与刷新持久化通过。限制：队列进程内、出队轮无独立停止/审批与实时SSE、附件临时保护同进程；已联合验收 ba81ad76 |
| FUNC-06 | 作业列表轮询而输出读取不自动追新；输出页可能无读取新输出入口 | 实时按字节偏移更新，能停止自动滚动，丢失字节提示，无重复/跨作业误读 | 远端 21a052f6；真实 WebHost+React 红绿对照（旧6B/后台11B），新自动 beta/gamma、收起停、展开偏移续读、终态停、跨宿主会话 owner 不变；11 项聚焦测试+tsc/build通过；旧 Linux kill exitCode 断言及 npm-cli 环境失败不计通过 |
| FUNC-07 | schedule 只有一次性内存定时器，24 小时上限，宿主重启丢失 | 持久化及重启恢复、暂停取消、漏触发策略、明确通知与权限；周期职责后续设计 | 源码确认，待设计 |
| FUNC-08 | 整会话可分叉，但任意历史消息分叉、真实 workspace 隔离、比较成果未形成闭环 | 从明确事件 seq 创建真实分支并保留来源，独立工作区副作用可控，对比真实结果 | 源码确认，待设计 |
| FUNC-09 | 轨迹标注前三段中第三段失败会抛出，前两段合法结果丢失、重试三次；关闭重新打开场景未实测 | 三个合成来源，第三段故障；保存前两成功；重新打开不调用模型，重试仅第三，原始会话不变 | 真实 hostd 红绿对照：旧版第三段故障 HTTP 500；新版 200 完成/完成/失败；重启恢复调用仍 3 次，精准重试仅增第三段至 4 次，重复 POST 不增调用，原始投影不变；远端 911a01df：原生 React 组件 jsdom 实测卸载重挂、精准重试 3→4；生产构建通过；最新本机整合版已通过真实 Chromium：开始2/3，刷新重新打开仍2/3、零新调用；只重试第三后3/3，原projection完全一致，证据 trajectory-recovery-browser.png |

| FUNC-16 | 联合任务重启测试主动发现：任务按设计标 interrupted，但收尾 job/end 持久化时 session 已 dispose，日志异常 | 真实宿主关闭/重启下先安全结算任务与 job 生命周期，再释放会话；可恢复状态与记录一致，不吞异常，不自动重复外部副作用 | 自主发现后真实红绿实测：旧关闭3 job 仅2 end且disposed；0c783db9修复后3/3唯一终态、interrupted不重跑、外部写一次、原文与权限/租约不变；112/112专项及check/build通过，已联合验收 |

## 原创探索与综合整合

- **EXP-01 轨迹特征化相交**：最新本机隔离分支，以官方已保存标注的角色+行为标签做有序 LCS，对照另一真实会话；共同与差异显示双侧原文锚点，不额外模型调用、不宣称语义相同，未完成/空/版本不一致/过大明确限制。本机独立 52ff0e3，6/6 宿主/React/算法、TS/JSDoc/生产 build；真实 Chrome 2对/1/0未对应且额外调用0；第二提交 f7ecac77 原生宽 sheet，桌面双栏、390px单列，Esc回轨迹与焦点；Chrome真实聊天/标注及证据对照通过，5次初始分类、对照零新增；待联合。
- **COMB-01 当前版本整合**：本机仅源码快照 314d521 为基线，独立分支 feat/studio-integrated-current checkpoint aeba479c，已包含会话管理/草稿、轨迹官方插件与恢复、日志、provider、profile及插件配置；实际生产 Studio Chromium 运行验收通过。保留用户 latest 外置 mode-router，不发布/覆盖其未公开源。UI 最新 feat/studio-ui-current 五提交 a526bd8e / 22200499 / 5efce13d / 3a7c208d / f55d8f88，独立 37/37、check/build、真实 Chrome 验收均通过；ModeInfo 真实中文选择行、首页重复 Enter 行已修，本机联合 c145b64d 已 check/build（660 模块）、91/91 定向测试通过；真实会话、轨迹恢复、跨context Activity、真实插件对照和模型/文件/移动等主要路径通过，关闭时序也已合入 4f30d954；联合验收 HEAD 9325d2fb9bd220f89e083a83e2e5ae6dc153b22b；随后启动器独立修复过期 daemon 元数据导致假在线，最终本地 HEAD f4a50e6a，实际启动→模拟中断→重启两次 HTTP200、资产/宿主均正确，工作树干净，无 remote；严格 check、生产构建 660 模块；UI 正确生产端口60项0 JS/HTTP错误，独立移动与桌面文件路径通过，关停/Activity/会话配置/任务日志33/33。实际原生 Studio 启动器 scripts/start-studio-review.ts（隔离 home、无真实凭据），从本机独立 checkout 用户终端持续启动 `npx --no-install tsx scripts/start-studio-review.ts`。常驻 loopback 不保证，用户终端保持前台启动；过期 daemon 不再假在线，实际启动/中断/重启两次均通过。期间 Windows断连均从已保存提交恢复并完成。未覆盖或发布用户 main。SSE断联后的任务接续/可恢复生命周期、Activity大历史扫描、真实用户项目/端点验收、旧轨迹工件显式更新等留后续自主维护；表中尚待设计的工作也不视为完成。

- **COMB-02 12/30早间自主维护**：保留第一轮 f4a50e6a 独立体验目录，第二轮独立本机 `feat/studio-integrated-next` HEAD `ba81ad76c4eceb7a3665c5b1f127e861e1fceea0`，clean/no remote。合入真实 Git 改动审阅 78c4c6f45 和材料队列 be4b935；根 check/build（662 modules）、48/48 定向 host/审批/会话/队列/关停/历史，实际生产 host+Chrome 两个永久验收脚本均通过。用户在独立 `harness-studio-integration-next` 执行 `npx --no-install tsx scripts/start-studio-review.ts 0`，shell 打印真实 loopback 地址；不保证常驻。默认隔离 workspace 不自动 init Git，审阅需真实 Git repo；用户自行配置端点。未推送用户未发布源码、未修改主仓或真实数据。

- **COMB-03 12/30 10:49 首次体验与版本校验**：发现 COMB-02 的默认验收工作区并非独立 Git 仓，首次无法直接体验真实改动审阅。独立本机 `feat/studio-integrated-sample` / `harness-studio-integration-sample`，HEAD `75c3e0ac77c901449afd89219d8f82082f9adabf`（基 `ba81ad76`，原主仓及验收分支未修改）。`npx --no-install tsx scripts/start-studio-review.ts 0 --sample` 创建新隔离 Git 仓及真实 staged/unstaged/untracked 文件、无须模型审阅；默认入口保留独立 home。每次启动独立 TypeScript/Vite 生产构建，校验 host PID/nonce/home/cwd/commit 和实际 HTML/JS/CSS 内容；终端打印提交及 UI 摘要。`npm run check`、662 modules 构建、真实 Chrome 加载相同构建/宿主身份、暂存和未暂存 diff、行反馈保留现有草稿、0 自动 send、Git 状态和会话历史不变；同一 checkout 普通与 sample 两实例并行，PID/nonce/home/cwd 不同，两份资产 HTTP200，原分支 HEAD 未变。两验收进程已停止；无远端、无真实模型凭据、无付费调用。样例仅为真实 Studio 的初次体验入口，不代替正常开发和产品验收。

- **COMB-04 12/30 12:18 断线回归与分支收敛**：用户要求按问题独立 fix 分支、按能力独立 feat 分支，唯一整合分支 `integration/studio`（原本机独立仓 harness-studio-integration-sample 中 75c3e0ac 原地更名，未动用户 main）。`fix/studio-chat-reconnect` 已完成真实红绿验证：旧版 Chromium 首段输出→刷新，turn/end=cancelled；新版 host-owned 普通轮次继续，重新加载真实 document 后恢复运行状态、最终结果自动同步，无重复调用，明确 Stop 仅停止目标轮，待审批刷新仍可真实处理；stale/wrong/cross-session Stop 409，旧无 runId 客户端仍断开取消。独立 b84ef2ee70efe62eecacb4d6033d0803fa32c819，68/68 相关回归、额外历史投影测试、check/JSDoc、662 modules、真实 Chromium 接续及已有材料队列通过；根独立复测9/9。已快进合入唯一 integration/studio 至 b84ef2ee，工作树干净，已合并的 fix 分支用非强制方式收尾（历史提交保留），实际用户正在体验的 75c3e0ac 服务不重启，下一次启动加载新版本。限制：宿主进程崩溃/重启不续跑，重连为1.5s持久化历史同步，非逐token重放，队列轮无独立Stop。用户真实主仓及会话未动。
- **UX-10 首次模型接入**：用户实测反馈空配置引导非常不方便；原配置实际存在，独立验收 home 不带既有供应商，不是代码回退。需要对无配置新用户从选择服务到配置、验证和开始对话形成原生简洁链路，既有配置用户不受干扰；`fix/studio-provider-onboarding` 已在独立 worktree 启动，测试只用合成配置。另有 `fix/studio-ui-extension-navigation` 正由 Gemini CLI 单独设计扩展页清晰信息层级，与其他修复分离。

- **UX-11 输入框整体性**：用户 12:21 两张真实截图：首页正文输入与下方悬浮模型/强度/命令/主题分离；会话输入控件各自边框、分割线，用户感觉 UI 解体。独立分支 `fix/studio-ui-composer-cohesion`，Gemini CLI 自主设计两态完整组件，实际深浅色、窄屏、附件/模型/模式/强度/发送/Stop/键盘等回归，不能仅移动按钮或独立演示。与首次接入守卫分开并串行整合。
- **FUNC-17 消息操作回归**：用户 12:21 截图当前助手消息仅复制，明确追问消息 fork 和常见操作。历史提交 `3ba940f1`（11/18）真实旧前端消息级复制、local vote、精确分叉、时间、用户长文本展开；Studio 新组件仅 CopyButton。宿主仍具真实 `POST /api/session/fork` 的 atSeq，当前整会话入口仍可用、旧 forkRun stub 不可用。独立分支 `fix/studio-message-actions` 已启动；验收必须证明用户/助手所选事件准确、原会话不变、后续消息未进入新分支、真实新会话可继续；保留已有复制、可访问性与真实操作，不伪造评价/重试/编辑等未接通能力。与更广泛原创 workspace 分叉研究区分。

- **COMB-05 12/30 12:31**：独立扩展页 UI `fix/studio-ui-extension-navigation`（原 db6edc33，两轮真实 Gemini CLI 设计/独立复核）重基后 ff317d1d，根 check/664 modules、实际 Chromium 全扩展安装/错误/启停/重载/配置/模式编辑/移动/暗色 + 真实断线重接联合验收通过，快进 integration/studio，已正常收尾分支，保留实图。首次模型接入 `fix/studio-provider-onboarding`（79cdeccb）重基后 157816b1531eb999bae1278bc074e593deb735de，根 check/667 modules、真实 Chromium 401→模型获取→选模型→实际合成请求、草稿保留、已有无目录的手工兼容默认不误拦截均过，已快进 integration/studio、正常收尾。当前用户体验仍在旧 75c3e0ac，未强制重启；真实主仓未动。
- **FUNC-18 Agent 原生会话动作**：用户 12:23 实图说“开一个新的对话”，chat mode 却解释无法创建及假装忽略旧上下文。专责成熟集成 `feat/studio-session-actions` 07622621：已独立真实模型 fixture 看到并执行受控原生动作、跳转新空白草稿而不产生空记录、原会话与草稿保留；重复、切会话/断线、停止、首条输入/无旧上下文均验证，26项回归；待串行整合。不把普通产品能力限制为 ReAct 专有，模式应描述运行组织方式，后续按真实使用价值审查 mode 设计。
- **UX-12 模式选择器**：用户12:23实图长英文契约占据菜单，明确要求将“边做边用工具”改成 ReAct。独立 `fix/studio-ui-mode-picker` 1e3aea5a 已通过真实三行菜单/准确自动或手动切换/自定义同 ID/390px/键盘/深浅色测试，待串行整合，扩展页也应一致传递真实 builtin 来源。
- **UX-13 会话导航**：用户12:24实图固定列表占大片空间、裸 ID、操作拥挤，明确希望抽离列表并按 Harness 特性设计召唤式交互；`fix/studio-ui-session-navigation` 已实机红测19条合成会话下永久240px rail、当前会话被排序推离可见区；Gemini独立实现，待真实验收。
- **FUNC-19 Think块功能回归**：用户12:29 实图；历史8de7c897记录Think UX、旧MessageItem有展开组件；底层3083f394/实际 assistant-blocks SSE 提供已返回并持久化的 reasoning，当前 client 过滤，Timeline 直接忽略该类型。独立 `fix/studio-reasoning-block` 已启动，恢复实际可展示文本、历史/实时完成态一致及工具顺序，不展示签名、加密内容，不伪造未返回的推理/逐token数据。
- **FUNC-20 用量与速度可见性**：用户12:31 实测。真实 `GET /api/usage`、attempt 首 Token 与调用耗时已存在，但普通 UI 没有相应入口。独立 `fix/studio-usage-visibility`；实际数据、上下文压力、明确口径的生成速度，未知不报0，不把产品内部技术字段当默认用户信息。
- **FUNC-21 权限策略**：用户12:31 实测。当前逐次命令审批，宿主 `yes` 启动控制与前端审批策略字段未形成实际可设置的会话策略。独立 `feat/studio-session-permissions`；默认保留审批、仅用户显式设置并由宿主执行真实边界，不能假造切换或自动绕过沙箱/审批。
- **AUDIT-01 12/30 主动八页走查**：真实生产 Chromium 核对活动、任务作业、轨迹、子代理、设置、改动审阅、文件和能力组装八项（扩展重基 ff317d1d，独立合成 workspace，无模型调用）。新增确证问题：①命令中心点任务/文件/轨迹/子代理 panel 后仍覆盖主区，焦点与主操作分离，截图 audit-tasks/audit-files；命令表实际重复“设置”和会话入口、Windows 仍显示 ⌘I/英文 Dark，源码确认 panel 只追加 panel 而 opensSurface 误标替换 overlay。②设置默认展示技术配置路径、重复3次进程环境说明、“用途/干活/work”、未知健康/计划状态、原始会话ID，截图 audit-settings；新用户引导已解决第一层，常规设置层级仍需单独优化；动态新增独立 provider ID 仍待真实宿主契约，不能用兼容槽位冒充。③文件列表默认显示 .git 内部目录、技术性只读上限，截图 audit-files，需明确隐藏文件/普通工作区视角。④活动默认重复显示“每3秒更新”技术实现空态；能力组装16条重复“宿主·继承默认”、首屏无选中能力+大空白，截图 audit-composition；改进用途/状态/默认选择等真实可操作信息。⑤历史 UI 对比确认旧 Reasoning、PlanCard、QuestionCard、ArtifactCard 曾经渲染，而当前 Timeline 移除；现存 plan/question/artifact 类型不代表当前真实 producer，继续审计运行契约，恢复有证据的能力，不造假。审阅及文件八页空态均无横向溢出；发现问题不是为了数量，逐项优先级与实际验收。证据保留本机独立 worktree harness-studio-ui-extension-navigation 的 tmp/audit-sweep.json、audit-*.png。

- **COMB-06 12/30 12:36**：模式菜单分支1e3aea5a 重基与扩展页一致命名修复后 c4e2e030，check/668 modules、真实 Chromium 3行240×218无滚动、键盘/深色/自动路由/自定义同ID/390px滚动验收通过，已快进 integration/studio 并正常收尾。原生会话动作分支07622621重基后2218f14f0abfe0e24d125d150f49cff6009109ca，根check/669 modules，实际模型动作→新草稿且原历史不动、重复/切走/断线/停止、首条消息以及旧断线回归全部通过，已合入并收尾。消息级分叉b0ce16c1、输入框整体性ae556a23分别真实验收完毕待串行整合；其他任务继续并行。当前用户实际体验服务仍不强制重启。
- **FUNC-22 标注非阻塞任务**：用户12:36实图，78个来源长标注请求，UI只能显示骨架。源码确认 TrajectoryFeatures 卸载即 abort，宿主 record-actions 绑定响应取消，插件每源已原子保存但客户端等待全部返回。需要宿主生命周期拥有任务，开始立即确认，逐源真实进度/部分完成，关页/切会话/重开不取消或重复模型调用，明确主动取消、失败与重启后只重试未完成源；保护既有真实标注记录，不碰正在运行的用户付费请求。独立问题待优先分支 `fix/trajectory-annotation-background`；待执行真实合成测试，不宣称已完成。
- **AUDIT-02 产品功能的真实可用性**：用户12:30 认为对话模式鸡肋，结合自然会话动作及工作区切换缺失，后续审视模式是否真的带来不同组织/行为价值，普通产品操作不应因模式被掐断；标准功能不应依赖用户切换到工具循环。用户截图中“怎么切换工作区”无法完成，已有独立 `feat/studio-workspace-switch` 正基于 hostd cwd 不变与 supervisor 真实边界开发。命令中心 panel 遮挡独立 `fix/studio-command-handoff` 已启动。

- **COMB-07 12/30 12:42**：消息级操作分支b0ce16c1重基到 bc7b1ca6a536e886f789b26a089de4f52d9a0853；根check/671 modules及真实 Chromium 历史/实时用户与助手精确事件分叉、原 JSONL 不变、无自动调用、子会话继续、刷新/键盘/窄屏、本地评价，以及原生会话动作完整联合回归通过。已快进唯一 integration/studio，正常关闭已合并 fix 分支。Think 块修复 d9c3a6a8、输入框 ae556a23、会话导航 2d90d4ef、用量显示 279721dd、命令交接 a3debba5 独立真实验收通过，按功能冲突顺序串行重基与联合验证。
- **FUNC-23 既有 Context Audit 插件恢复**：用户12:38追问上下文用量插件。历史 63aa18dc 明确将 context-audit 从主仓迁入独立 `new-harness-plugins`；本机原插件仓实际存在 host+ui，两端真实测试6/6。当前体验 home 仅安装轨迹插件、没有任何 UI 插件，是验收环境配置遗漏，不是源码功能删除。当前标注77/78完成（1失败，待处理0），仍有其他会话待审批，避免未获授权重载；用户已明确请求恢复插件，等待安全边界后在独立体验 home 仅安装 context-audit，验证 host 视图与 UI boot 实际可用，不复制密钥，无模型调用。
- **FUNC-24 插件全量重载妨碍连续工作**：用户追问为何安装所有东西会重启。源码确证 `finalizeChange→load→unloadAll`；真实独立红测正在执行的 alpha 工具因安装不相关 beta 被 dispose，返回 disposed（非成功）。独立分支 `fix/plugin-incremental-reload` 正推进：仅目标及真正依赖受影响实例重新加载，保持无关运行与状态，真实依赖、失败回滚、受影响插件边界单独验证，禁止伪造全局无中断。轨迹后台标注 `fix/trajectory-annotation-background` 已另行实装推进。

- **COMB-08 12/30 12:54 批量联合验收**：消息动作 bc7b1ca6 后，统一输入框经重基为33baa0e4，Gemini 原生设计、首次接入/真实模型推理wire/移动/断线/消息叉/会话动作联合通过已合入并收尾。新建一次性的无命名分支 QA worktree `harness-studio-integration-qa` 串行合并八条各自验收的分支（真 Think 20fcaa2b、命令交接 a3debba5、用量 279721dd、权限 b83cc66b、工作区 06f52bf4、召唤会话 681c5404、标注后台 53230da6、插件增量 c6da80ae），解决 Composer 权限/附件冲突、保留真正来源锚点、复用同名时间辨识；联合 check/JSDoc/677 modules、21/21 host/投影测试与14条真实 Chromium 入口链路（composer、permissions、mode-picker、provider-onboarding、usage-visibility、reasoning、message-actions、session-actions、connection、session-navigation、command-handoff、workspaces、trajectory、sessions）均通过。合并过程发现 Think 单测遗漏新 message-committed 事件，按真实 SSE 补用例；移动转桌面点暗色失败，诊断实际按钮无回归，等待入场动画完成后仍以真实物理点击再次通过。最终唯一 `integration/studio` HEAD `9387594dcae6ad4cd98af85e97a6d1211a1ea231`，已无强制删除地关闭全部8条已合入分支，保留工作目录及截图，真实主线db63b2a3不变。真实用户预览仍是75c3e0ac且现已无正在进行或待审批任务，询问是否重启及是否授权工作区范围。独立上下文审计插件已按用户确认安装到当前预览：context-audit loaded，UI boot 实际注册，record view 200，原 OpenCode 配置未变，不重启宿主。限制：官方轨迹插件已安装旧工件需要针对性升级后新版异步API才生效；工作区切换仅明确授权的本机根内独立实例，不自动复制凭据、不在远程/supervisor world假装支持；权限默认询问，显式记住仅相同cmd/cwd/当前session/当前进程，重启/fork/切策略不继承；Think仅已提交真实推理文本，速度为最近完成模型输出/整次耗时，不伪造实时数据/上下文窗口；增量插件安装无关插件不重载，目标及依赖自身重载仍可能打断其当前工作。
- **EXP-02 原创实验分支**：基于真实标注对照的事件锚点与现已修复的消息分叉，探索从未对应证据片段明确创建实验会话，并利用持久化 fork lineage 实现“仅比较分叉后”以区分继承的历史和真正变化；不宣称行为语义相同、不会自动模型调用或回滚文件，独立 `feat/studio-trajectory-experiment` 基最新9387594d，进行中。

- **COMB-09 12/30 13:08**：独立原创轨迹实验 64efc3e2、活动页性能与交互 c05ccb72、常规设置层级 31baeb36 三条独立分支已合入隔离 QA；处理共享 JSONL 扫描冲突时保留真实 forkedFrom/inheritedEventCount。check/JSDoc、678 modules 生产构建、27/27 持久化/会话/轨迹/活动回归通过；五条真实 Chromium 端到端（实验分叉、活动、设置、手工路由、首次模型接入）通过。新稳定 `integration/studio` HEAD 4cec616fd3e53e5d55f8f8a2f83aff6d6294fbf1，三条已合入开发分支均普通关闭，工作树及实图保留，尚未重启实际预览。实验真实事件精确 fork、原文逐字节不变、不调用模型，手动继续后只对照两侧实际分叉之后的标注，排除继承历史。活动独立基准520会话/31,200事件/约17MB，每轮热请求历史读521→0，独立基准256–324→64–95ms，联合复验热请求受并发波动但历史读取仍0；首屏4→8，网络陈旧提示与禁止陈旧审批、恢复、长列表分页、真实审批和后台作业、rename/append/corrupt/repair只读取相应文件、delete/重启验证通过；首次冷启动仍需索引读取全部历史。设置经官方 Gemini CLI 独立设计，常用默认模型与服务、外观放前，诊断折叠；401→正确 Key→真实目录发现、共享默认选项即时更新、刷新持久、不覆盖自定义手工路由，真实桌面/暗色/390px/键盘通过，默认模型可能影响当前会话的真实宿主语义有明确提示。真实用户凭据与会话不参与验收。后续另开 `fix/studio-file-workspace-experience` 和 `fix/studio-capability-assembly-experience` 两独立工作树批量修复 AUDIT-01。

- **DEPLOY-01 12/30 13:12**：用户明确选择“更新并开启工作区切换”，已复查实际旧进程5564／75c3e0ac 无非终态活动，停旧预览，仅离线事务替换官方轨迹插件（同版本0.1.0、工件变更），前后核对既有 OpenCode 配置与 context-audit UI 文件未改，复用原 review home。实际新预览8180、4cec616f、OpenCode，两个插件均 loaded、历史 activity 保留；按用户明确范围 G:\work 开启本机工作区切换，使用本机授权访问链接打开浏览器，不公布访问凭证，不替用户选择实际目录。不同工作区 home 与会话独立，不自动复制凭据信息。
- **COMB-10 12/30 13:14**：能力组装 ad48c7ae、文件工作区 dbf1bf59 均经官方 Gemini CLI 独立设计与原生真实浏览器验收；共享 QA check/JSDoc/678 modules 生产 build，两个真实浏览器验收和宿主/Studio 两项真实配置回归全过；能力组装默认选实际配置、分组无重复默认状态、无变更不重载、预览不写盘、确认真实字段持久化与 revision 变化，窄屏无溢出；文件默认过滤 .git/node_modules，保留业务点文件、显式切换，防止较早请求晚到覆盖当前文件、刷新保留目录、键盘、空文件/目录及磁盘删除恢复，宽工作区/390px 联合验收通过。未增加编辑/搜索索引或未声明的新组件安装能力。稳定 `integration/studio` 0fe310059b6e266fd9bae50a7ddfa5a65cc98c23，已普通关闭两个合并分支；实际体验保持在用户刚批准运行的4cec616f，不擅自重启。
- **BRANCH-AUDIT 13:15**：本机各独立仓库 19 个不同本地分支名、GitHub 7 个（重叠3个，合计23个不同名，非在开发的分支数量）；本轮后续13条独立开发分支全部正常收尾。整合仓只剩 integration/studio 和旧 feat/studio-integrated-next（后者已为祖先）。原始 G:\work\harness 的 main=db63b2a3，领先 origin/main 14，工作区有未提交变更；feat/official-product-layers 为 main 祖先，但对应 worktree 所有权不匹配，禁止绕过保护。历史 integrated-current/next/sample、local-source-snapshot 都为整合祖先；历史 changes-review/close-order/queued-materials/trace-exploration patch-equivalent；provider-maturity、activity、composition-current、ui-current 的部分 hash 因重新集成改写，已对应1b8810cb/f4ef37ad/6911af6b/0b0223bb/f3a3bda5等实际集成提交，不能把 hash 不同直接当作缺失功能；旧产品/两条Gemini实验及远端早期原型尚未逐项核实，不删。当前主线及遥远历史分支保持原样。

- **UX-14 13:19 实际消息排版**：用户真实新版4cec616f截图，正文普通段落、列表前后留白明显过大，“比如：”到第一列表项约48px，列表末项到结尾约50px；阅读节奏松散。已开启 `fix/studio-message-spacing`，以真实中文 Markdown fixture 对段落、列表、标题、代码、引用、表格、Think、工具及消息操作统一节奏，桌面/深色/窄屏真实 Chromium 验收，不以单纯压缩空白充数。
- **FUNC-25 / UX-15 13:19 实际权限菜单**：用户真实截图，权限选择为浏览器原生 select，展开位置与组件设计不协调；只提供逐次审批、可记住命令、禁止需审批命令，缺少常见的完全权限。独立 `fix/studio-permission-picker`，审计实际 session 命令审批、宿主配置上限及沙箱边界，提供真实用户显式选择会话权限档位与原生紧凑菜单。完全权限仅在产品实际授权能力内取消 Studio 逐次审批，不绕过系统、外部或宿主授权，不默认启用、不自动批准既有审批，不替用户变更权限。真实合成无害命令、scope、刷新、会话切换、权限限制与键盘/移动端验收。

## 验收约束

- 应用真实 Studio 与真实宿主；使用现有 scripted provider 夹具，数据必须标注为测试，不读实际会话、不消耗真实模型额度。
- UI：截图+交互而非只比较源码；登录/端点不可用、空状态、长会话、窄屏、键盘、网络失败。
- 功能：检查后端持久状态、API 请求及次数、重新加载；包含成功、失败、取消和恢复；测试只操作合成数据。
- 每项完成必须有代码提交和可复现测试证据，未完成保留状态与下一步。UI 分支合并前需先验收与功能分支兼容。
