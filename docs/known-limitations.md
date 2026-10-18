# 已知限制与未实现事项

> 诚实工程原则：以下为当前版本（v0.1.0）真实存在的限制，不回避、不伪装为已实现。

## AI 动态新增地点（LOCATION_ADDED）

- 新地点是**运行时事件归约产物**：与 `world.locations` 双写的同时保留 `dynamicLocations` 叠加层，随**快照与导出文件**持久化；**世界文档（`worlds` 仓库）本身不含它们**——世界编辑器仍只显示作者原始定义，作者不会看到 AI 生成的地点。
- 快照必须携带叠加层：否则「快照 + 其后增量回放」会丢掉快照之前落地的新地点（已由 `SerializedGameState.addedLocations/addedConnections` 处理，旧快照缺字段时按空处理）。
- **不设数量/频率上限**（按产品要求让地点随剧情自由生长）：只有结构性守卫（id 格式与唯一性、名称 ≤30 字、描述 ≤400 字、类型白名单、危险度 0-10、通行时间 1-1440 分钟、连接起点必须存在且不等于新地点）。若 AI 反复捏造地点，日志里会看到大量 `LOCATION_ADDED`。
- 新地点一律 `discovered: true`（由剧情产生即视为已发现）：地图立即可见，且可立即沿新连接前往；AI 只在提示词的【已知地点】清单（上限 12 条）范围内选择连接起点。
- 作者后续手动在编辑器里加同名 id 地点不会与运行时的动态地点冲突（世界文档与叠加层各自独立），但两者的名称/描述可能出现语义漂移。

## AI 用量统计口径

- 数据源是持久化请求日志：**只扫描最近 500 条**（`usage-service.MAX_LOGS_SCANNED`），超出部分不计入并在面板上显式提示。
- 失败/超时/取消的调用**也记一条日志**（有分类与脱敏摘要），但失败时供应商通常不返回用量 → 这些调用只计入「调用次数」，不计入 token。
- 浏览器被强杀、页面崩溃时那次调用没有日志（写日志发生在请求返回之后）。
- 只做 token 统计，**不做费用换算**：价格由用户与供应商约定，未配置时 `estimateCost` 返回 `known:false`，面板不显示也绝不冒充 0。
- 缓存命中率仅在供应商返回缓存字段时显示（`cachedReadTokens`/`cachedWriteTokens`），否则显示「未知」。
- 日志里的错误信息是**白名单摘要**（HTTP 状态码 + 是否含疑似密钥片段），不含供应商原文——排障时看不到原文细节是有意为之。

## 2026-10-18 审查修复后仍然存在的结构性事项

- **模块依赖环**：`engine ⇄ ai` 仍为值级双向依赖（`engine/proposal-verifier` 复用 `ai/output-validator.checkReferences`；`ai/*` 大量引用 engine 注册表与状态类型）。`engine ⇄ relations` 亦为双向（6 处 engine → `relations/favorability`，`relations/greetings` → `engine/time-engine`）。未做契约层拆分。
- **store 未拆分**：`app/stores/game.ts` 仍同时承担回合编排、AI 提议落地、叙事生成与 UI 快照；`turnId` 字典序契约、图遍历与 `startingGold` 常量仍在 store 内。`game-proposals.ts` / `game-narration.ts` 的拆分尚未进行。
- **长函数/长文件**：`game-state.applyEvent`（约 430 行 switch）、`AiService.generate`（约 190 行）、`turn-pipeline.ts`（约 800 行）、`game.ts`、`SaveView.vue` / `GameView.vue` 仍未拆分。
- **剩余死代码**：`ai/token-stats.ts` 的 `aggregateUsage` / `cacheHitRates`、`engine/random-source.ts` 的 `records` 字段与 `RecordingRandom`、`plugin/ui-registry.ts` 的 `unregister*` / `listPluginComponents`、`db/migrations.ts` 的 `MIGRATIONS`（未接入升级路径）尚未处置。
- **`relationships` 对象仓库**：`schema.ts` 中声明但没有任何读写方（空 store），删除需要数据库版本迁移，暂保留并在此声明。
- **可访问性未全量核验**：`global.css` 已有 `:focus-visible` 与 `prefers-reduced-motion` 降级；但 `GameView` / `CharacterView` / `InventoryView` / `QuestView` / `MapView` / `RelationshipsView` / `JournalView` 仍缺 `aria-*` / `<label>` 覆盖，未按 Web Interface Guidelines 逐条审核（对比度、键盘路径、焦点管理、响应式断点）。
- **魔法数字仍有残留**：fixpoint 上界已命名为 `MAX_DERIVE_ITERATIONS`，但好感度上限、topK 默认值、重试策略、`startingGold` 等仍以字面量分散在多处。

## 引擎与状态

- **权威状态为事件溯源**：`GameRuntime.load` 只读事件日志（快照 + 增量）重建状态。实体文档（characters/quests/items）仅作查询缓存。因此父时间线与分支共存时，同一领域 ID 的实体查询缓存可能相互覆盖——权威状态不受影响。
- **派生不动点有界（≤5 轮）**：一次提交引发的派生（任务目标/阶段/完成/解锁、定时事件、战斗结束）在同一事务内迭代求解；达到轮次上界仍不收敛时停止派生并 `console.warn`，超限轮次的派生事件**既不写入日志也不留在内存**（玩家路径不阻断本次提交；AI 提议路径整批拒绝，派生风暴不入不可变日志）。
- **派生函数是纯函数**：只读状态、只返回事件，状态迁移一律经归约器（`applyEvent`）写入；任务的 `locked → available` 有独立系统事件 `QUEST_UNLOCKED`（**不可由 AI 提议**），全量回放后解锁状态与事件日志一致。
- **提交流水线串行化**：`submit` / `submitProposals` / `spawnCharacter` / `startCombat` 排队执行；写失败时仅当内存状态仍是本次草稿才回退。IndexedDB 唯一索引冲突（多标签页同时提交）会给出可读提示，此时需刷新页面重建运行时。
- **回合数推导**：`turnCount` 不编码在事件中，回档 / 分支 / 导入时按去重行动数推导，剔除系统伪行动（`spawn_character` / `start_combat`）与 AI 提议批次（`ai-prop-*` / `ai-confirm-*`）——**全库只有一套实现**（`engine/turn-count.ts`，存档侧 `deriveTurnCount` 转发）。正常路径仍以状态头为准；**旧版本可能已把放大的回合数写进状态头**，这类历史数据不会自动重算（回档或重新导入可修正）。
- **实体文档只写变更项**：每次提交按「与上一状态逐条比较」只写发生变化的角色 / 任务 / 物品 / 地点文档（消除每回合全量重写的写放大）。这些实体仓库当前没有生产读者，权威状态仍是事件溯源。
- **深拷贝语义**：`db/clone.ts` 优先 `structuredClone`（保留 `NaN`/`Infinity`/`undefined`/`Map`/`Set`），仅在遇到不可结构化克隆的对象（Vue 响应式代理）时回退 JSON 往返——该回退路径会丢 `undefined` 字段并把非有限数变成 `null`。
- **插件事件归约**：仅支持 `PLUGIN:` 前缀且由插件提供 `reduce` 的事件；未安装插件时这类事件被忽略（降级加载）。
- **结局**：结局由 `ruleset.endingConditions` 派生触发并记录 `currentEndingId`，但触发后**不关闭回合、不锁定行动**（可继续游玩）。`endingInfluences` 已参与结局选择（按 `endingSelection` 加权），但**加权权重是全局常量**（main 3 / side 2 / hidden 2 / weekly 1），世界作者暂不可配置。
- **自定义条件**：世界声明的 custom 条件必须有求值器，否则**启动即报错**（内建条件包覆盖两个内置模板；其他条件需插件提供）。
- **任务超时**：超时为近似判定（按 `turnCount` 的倍数），非精确到期回合。周任务不受此影响（走 `expiresAtWorldTime` 世界时间）。
- **周任务**：抽取用 FNV-1a 哈希锚定 `worldId + weekIndex + 槽位`，同一世界同一周的结果稳定；但**模板池条目顺序变更会导致后续周的抽取结果漂移**（历史周任务定义已随事件快照固化，不受影响）。

## AI

- 浏览器直连供应商，受 CORS 限制；无自建后端。密钥在浏览器内无法对使用者本人保密。
- **AI 提议事件已按四级权限分级落地**：`auto` / `conditional` 自动进入回合管道（`conditional` 落地前跑规则引擎复核），`confirm` 需玩家在右栏逐条确认，`restricted` 拒绝。落地是**独立的后续系统回合**（`source: "ai_proposal"`），与玩家回合同 `turnId` 但**不推进 `turnCount`**。已知限制：
  - 提议落地批**不推进世界时间**（时间仍只由明确行动推进），因此 AI 提议的状态变化与玩家行动是同回合内的先后两笔。
  - 待确认提议的「回合失效」按 `turnId` 字典序判定先后，依赖 store 生成的单调 turnId；**旧存档里的随机 uuid turnId 混用时先后判定可能不精确**，兜底是确认前的 full 复核。
  - 同一回合以**首次落地为准**：重试叙事只重写叙事文本，**不重新落地提议与好感度**（否则文本 / 状态 / 确认卡片三者会互相矛盾），界面会明确提示这一点。
  - 归约阶段逐条处理：某条提议在归约时抛错只**剔除该条**并显式提示（不再连坐同批合法事件）；若整批提议全部失败则整批忽略、不写空批次。
  - 行动幂等：玩家行动带 `act-<turnId>-<内容哈希>` 幂等键，UI 结算期间重复点击被直接拒绝（不会产生第二个回合）。
  - `confirm` 级提议若确认时 schema/归约失败，记录**保留 pending**（语义 = 什么都没发生），可手动拒绝或等下一回合失效。
  - 供应商错误信息**不回显原文**（白名单化：只暴露 HTTP 状态码与「是否含疑似密钥片段」），因此排障时看不到服务商返回的细节文本。
- 流式生成只用于**首次尝试**：质量重试走非流式（避免 `onDelta` 收到两次尝试的拼接文本），日志中的 `retryCount` 对流式分支恒为 0。
- GOLD 变动上限（±1000）、伤害上界（与目标 maxHp 取大）、**单条世界时间推进上界（7 天）**、**单条经验授予上界（10000）**、状态效果持续回合上界（1000）都是**全局常量**，世界规则暂无对应字段。
  - 升级提议受「等级上限 + 不可回退 + 经验门槛（世界 `expRequired` 公式）」三重约束；经验门槛在公式不可用时跳过，仅保留上限约束。归约层另做防御纵深：世界时间单调不回退、等级钳制到 `[1, levelCap]`。
  - 「隐藏类提议」的判定是本仓库自定（`NPC_LEARNED_FACT` + `type === "hidden"` 的任务事件），不是世界可配置项。
- 近期上下文（RecentContext）摘要段注入未启用；向量检索未实现（设计上为可选）。
- **冲突检查结果会被消费**：生成后跑八类权威事实核查（`modules/memory/conflict-checker`），判为 `reject` 的冲突会**丢弃本次 AI 叙事、回退本地叙述器文本**并提示原因（同时不落地该响应的提议与好感度）；仅需 `revise` 的冲突只提示、仍采用 AI 文本。其中「未到期定时事件被提前触发」「知识注入缺少来源事件」「未兑现承诺被声称完成」三项为确定性规则，其余为关键词启发式。
- **叙事钩子扩展点已接线**：`before_generate` / `after_generate` / `on_repetition` 三个阶段都会执行已注册钩子（内置或沙箱插件均可注册），钩子异常被隔离且不影响主流程。

## 记忆

- 检索为结构化索引 + 中文二字滑窗/英文分词的关键词匹配，非向量语义检索。
- 摘要为抽取式，仅为检索辅助，不是事实来源。

## 存档

- 存档存于当前浏览器 IndexedDB；清理浏览器数据会丢失本地存档，请导出备份。
- 导入为九步校验：除结构/摘要/世界定义/事件链/引用/状态一致性外，还会逐条校验事件载荷 Schema 并在内存里试重放整条时间线；写入按「已写主键清单」记账，任一步失败即删除本次写入（不留下「合法前缀 + 无状态头」的半完成存档）。
- 插件的导入数据有硬限额：单值 64KB、单插件 200 键、总计 2000 键 / 2MB，且插件标识与键不得为空、含冒号或超长（主键为 `插件ID:键` 朴素拼接，禁止冒号以防跨插件覆盖）。超出即拒绝导入。
- `redacted` 插件数据策略在缺少插件脱敏函数时整块丢弃。
- 导入不支持外链插件的自动安装。

## 插件

- 外链插件运行在 `sandbox="allow-scripts"`（无 `allow-same-origin`）的 iframe 中：**读不到宿主 localStorage / IndexedDB / DOM**，一切能力经 postMessage 协议回到宿主并按权限逐调用检查。沙箱能力边界（fail-closed，安装期即拒绝不支持项）见 `docs/plugins.md` §2.1：沙箱插件只能用 `formula` / `worldTemplate` / `narrativeHook` / `storage` / `log`；`actionType`、`eventType.reduce`、`saveMigrator`（需同步回调）、`questCondition`、`memoryExtractor`（需活状态读取器）、`uiPanel`、`debugTab`（需活 Vue 组件）、`aiProvider`（会拿到明文 API Key）只对内置插件开放。
- **沙箱不限制插件的网络出口**：插件仍可自行 `fetch()` 并把收到的叙事/配置外发，因此外链插件必须先进主机白名单（默认**空**）并经过「完全信任」二次确认。
- 沙箱路径的端到端加载未在自动化测试中覆盖（单元测试覆盖入口校验、信任门禁、协议信封、冲突检测、能力边界；`npm run e2e` 覆盖管理页交互），真实外链插件仍需在浏览器中实机验证。
- 内置插件（`builtin:`）与宿主同 realm，属首方代码：门面之外的宿主对象不做隔离。
- 插件的敏感权限默认不授予，需在插件管理页显式授权。

## 性能

- 性能基线在 `fake-indexeddb`（内存）下测得，真实浏览器磁盘写入更高；结果见 `docs/testing.md`。
- 未包含端到端 5000 回合可玩压力测试（合成历史用于记忆检索压力；状态提交在短会话真实运行时测量）。

## UI

- 叙事流为直接渲染而非虚拟滚动（当前条目量级下足够；超长会话可后续引入虚拟列表）。
- 世界编辑器沿用阶段 1 的表单化实现；部分高级字段以 JSON 形式编辑。
- 移动目标列表按连通性列出，不预判通行/进入条件是否满足：被条件拦下时以明确报错提示（而非静默失败）。
- **目标指示是纯本地推导**（`modules/guidance`），只从权威状态反推「当前该做什么」，不理解自然语言，也不会给出任务文本之外的额外提示；世界作者不写清楚目标描述时，指引也只能照搬那段描述。
- **目标地点 / NPC 的跳转落到地图页与关系页的总览**（当前没有地点详情页与 NPC 详情页），链接文字写明具体名称以补偿。
- **新手教程进度存 localStorage**（`lappland:tutorial:<worldId>`），不进存档、不参与回档：换浏览器/清数据后教程会重来（老存档除外，`turnCount > 0` 一律视为已跳过）。
- **教程步骤的高亮是「描边 + 文字指明」**，不是遮罩式逐步引导（未做元素级 tooltip/聚光灯）。
- 推荐行动的两段式前置路径按**连通性最短路**给出，不预判通行条件；被拦下时同上，明确报错。

## 内容与 NPC

- 初始 NPC 来自世界名册（`npcs`），按名册生成后**不移动、无日程行为**；`schedule`/`dialogueHints` 不参与运行时表现。
- 交谈为结构化事件（`CHARACTER_TALKED`），没有按 NPC 编写的固定对白文本；对白由叙事层（本地叙述器或 AI）生成。
