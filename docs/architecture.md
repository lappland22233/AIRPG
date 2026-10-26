# Worldloom Engine 架构设计

> 版本：v0.1（阶段 0 产出，随实现演进更新）

## 1. 设计原则

1. **确定性优先**：游戏事实（属性、物品、任务、时间、关系、生死、事件历史）只由规则引擎通过事务写入；AI 只能提议，不能直接改变状态。
2. **事实与叙事分离**：AI 输出（narration/dialogue）与结构化事件提议（proposedEvents）分离处理；叙事草稿可因质量重试重写，已提交的事实不可因重写改变。
3. **事件溯源**：所有重要状态变化都对应不可变事件；当前状态 = 快照 + 事件增量回放。
4. **记忆分层**：权威状态 / 事件历史 / 结构化长期记忆 / 近期上下文四层，按需检索，上下文预算受控。
5. **诚实统计**：缓存命中、Token、费用必须来自供应商真实返回；缺失显示"未知"而非零或虚构。
6. **无伪实现**：未实现功能必须显式标注；测试未实际运行不得标记通过。

## 2. 分层架构与依赖方向

```
视图/组件 (Vue SFC)
   │  只读 stores + 调用命令式服务；不得直接改核心状态
Pinia Stores
   │  编排领域服务；不实现规则
领域模块 (src/modules)
   ├── engine   规则引擎/行动/事件/事务/战斗/任务/物品/时间/随机源
   ├── ai       供应商适配/请求管理/Prompt/上下文/缓存/输出校验/重试
   ├── memory   事件存储/索引/检索/摘要/一致性/冲突检查
   ├── narrative 叙事导演/重复检测/质量评分/停滞检测/风格
   ├── save     存档/快照/时间线/迁移/导入导出/完整性/恢复
   ├── plugins  插件 manifest/权限/注册表/管理器/宿主/API/存储
   ├── world    世界 schema/校验/规则/模板/序列化
   └── debug    诊断/追踪/性能/Prompt 检查
Repository 层 (src/db/repositories)
   │  唯一允许访问 IndexedDB 的层
IndexedDB
```

约束：

- 引擎内核（engine / memory / save / plugins）**禁止 import Vue 相关模块**，保证可在 Vitest 独立测试。
- 插件只能通过 `PluginApi` 门面访问引擎能力，不得直接操作 IndexedDB、Pinia 或绕过规则引擎。
- 领域模块之间通过明确的接口调用（如引擎通过 `EventStore` 接口写事件，不关心存储实现）。

## 3. 核心回合管道

```
玩家输入 / AI 建议 / 系统指令
  → GameAction（结构化行动，唯一 actionId）
  → ① 结构校验（ActionTypeRegistry：类型已注册、参数符合 Schema）
  → ② 角色校验（存在、存活、可行动）
  → ③ 目标校验（存在、可达）
  → ④ 地点/距离/权限/前置条件校验（含插件注册的 questCondition 等钩子）
  → ⑤ 资源校验（物品、货币、行动点、冷却）
  → ⑥ 规则引擎结算（纯函数 + 可注入 RandomSource，产出 ProposedEvent[]）
  → ⑦ 事务提交（状态 + 事件同一事务原子写入；actionId 幂等）
  → ⑧ 事件日志追加（seq 单调递增，事件不可变）
  → ⑨ 派生状态更新（任务状态机、关系、世界时间推进、NPC 认知）
  → ⑩ 记忆索引更新（抽取 S/A 级记忆、更新倒排索引，可后台）
  → ⑪ 上下文构建 → AI 叙事生成 → 输出校验 → 重复检测/质量评分 → 展示
```

关键机制：

- **幂等**：`actionId` 唯一。重复提交返回已有结果（事件与状态 diff），不重复执行。AI 请求失败/重试/页面刷新均不会造成重复奖励、扣款、任务或时间推进。
- **原子性**：一次行动产生的多个事件与状态变更在同一 IndexedDB 事务中提交，任一步失败整体回滚。
- **可回放**：状态可从"最近快照 + 其后事件"完整重建；事件引用对象必须存在（或记录合法删除）。
- **随机可复现**：所有随机判定走 `RandomSource` 接口（可注入种子），每次判定记录种子与结果。

## 4. 事件模型

事件是唯一的事实变更记录，字段（详见 data-model.md）：

```
id / timelineId / turnId / seq / type / actorId / targetIds / payload /
occurredAt / sourceActionId / rulesetVersion / causationIds / importance(S/A/B/C)
```

- `seq` 在时间线内单调递增；回档分支从分叉点继续递增（新时间线从共享前缀的 seq 继续）。
- 纠错 = 补偿事件（如 `ITEM_REMOVED` 抵消错误的 `ITEM_ACQUIRED`）或新分支，不允许修改/删除已提交事件。
- 核心事件类型目录（PLAYER_MOVED、ITEM_ACQUIRED、GOLD_CHANGED、DAMAGE_APPLIED、CHARACTER_DIED、QUEST_*、RELATION_CHANGED、WORLD_TIME_ADVANCED、NPC_LEARNED_FACT、PROMISE_*、RULESET_CHANGED、ENDING_TRIGGERED……）在 `engine/event-log/event-catalog.ts` 注册；插件可注册新事件类型，但必须带 Schema 且仍走统一管道。

## 5. 规则引擎

- `formula-registry`：默认公式（maxHP=50+5×体质、maxMP=20+3×智力、attack=2×力量+装备、defense=体质+装备、hitChance=clamp(80+0.5×(攻敏−守敏),20,98)、damage=max(1,floor(攻击×倍率−防御×0.5))、暴击 5%/1.5×、EXP=100×level²、等级上限 100、属性 1~100）。
- 公式可被世界规则集覆盖（创建世界时显式修改），也可被插件在权限允许下覆写；覆写记录 `RULESET_CHANGED` 事件与新规则版本。
- 子引擎：combat-engine（回合制、速度/行动点、状态异常、撤退/投降/死亡、战利品结算）、quest-engine（状态机 + 目标/条件求值）、weekly-quest-engine（周任务确定性生成/刷新/作废）、ending-engine（按 `ruleset.endingConditions` 派生结局，一经触发不可重复）、inventory-engine（交易原子性）、time-engine（世界时间、昼夜、定时事件）、attribute-calculator（基础/装备/临时/最终分离计算，不重复叠加）。
- `builtin-conditions`：内置模板世界声明的 custom 条件求值器（任务收束目标、结局、潮汐窗口、饰品位通行等），并在启动时校验「世界声明的条件是否都有求值器」，缺求值器直接报错而不是静默恒假。
- 关系与经济辅助模块（**纯函数、无副作用**，UI/引擎多处共用同一套定义）：
  - `modules/relations/favorability.ts` —— 好感度档位（交心/熟络/平常/疏远/冷淡）、奖励倍率、信任度策略常量。**好感度与信任度是两个独立数值**：信任（`dimensions.trust`）靠「做事」（完成任务 +15、对话 +1 且有天花板 40），好感（`RelationshipState.favorability`）靠「相处」（AI 对话专用输出字段驱动），好感决定奖励比例。关系非对称，「NPC 好感度」= `npc.relationships[playerId].favorability`。
  - `modules/relations/greetings.ts` —— NPC 主动招呼台词生成（按好感度档次，确定性取模，纯表现层不产事件）。
  - `modules/economy/pricing.ts` —— 交易定价：基准价取 `ItemDefinition.buyPrice`/`sellPrice`（**首次接线，此前是死字段**），再按好感度折扣（买入 `×(2-mult)`、卖出 `×mult`）；无价格字段返回 -1 表示「不接管」，调用方沿用自报金额。
  - `modules/engine/loot-engine.ts` —— 战斗战利品：击败 NPC 掉落其持有物品/货币，按好感度加成。

## 6. AI 服务层

```
AIService
  ├── providers/            OpenAI 兼容 Chat Completions 适配器（默认）+ 可注册适配器（Responses API 等）
  ├── request-manager       超时/取消/有限重试/指数退避/去重/流式 SSE 解析/错误分类
  ├── prompt-builder        三段式组装（稳定前缀 → 动态上下文 → 输出约束）
  ├── context-builder       上下文预算分配与裁剪（超限按既定顺序降级）
  ├── cache-manager         本地上下文缓存键（worldId+timelineId+seq/状态版本+地点+任务+角色+规则版本+记忆索引版本+Prompt 版本+行动类型+导演指令）；供应商缓存参数经 cacheParamsFor 门禁透传；命中统计口径
  ├── usage-service         请求日志 → 本局用量报告（token 口径：输入/输出/缓存读取、成败分桶、按模型分组、最近调用明细）
  ├── output-validator      AIStoryResponse Schema 校验 → 引用存在性（角色/地点/任务/物品/实例/货币/结局）→ 事件四级权限；
  │                          落地时另有「NPC 知识可达性」检查：NPC_LEARNED_FACT 的 sourceEventId 必须指向本时间线真实存在的事件
  └── retry-manager         网络重试与"质量重试"分离：质量重试只重跑叙事草稿，不重复提交状态
```

- 事件权限四级（**只决定落地方式，不降低复核强度**）：自动允许（环境/对话/非关键细节）→ 条件允许（普通 NPC 行动、一般物品、非关键任务进展）→ 需要确认（重大剧情分支、重要承诺、重大阵营变化）→ 严格限制（玩家/核心角色永久死亡、唯一物品永久丢失等不可逆结果，必须满足明确规则或玩家确认策略）。`auto` / `conditional` 一律自动进入回合管道，且落地前都要过**同一套完整复核**（引用存在性 → 载荷地点引用 → 角色可行动 → 类型级守卫 → 隐藏类禁令）——**不存在按权限层级降级复核的路径**：世界时间单调性与单条推进上界、等级上限与经验门槛、伤害上界、移动连通性与进入条件、任务目标进度等守卫对 `auto` 层级同样生效；系统内部事件（周任务刷新/接取/到期）则一律拒绝 AI 提议。
- **AI 提出的事件不等于事件已经发生**：必须经回合管道结算后才成为事实。
- **动态地点**（`LOCATION_ADDED`，`auto` 层级）：AI 可随剧情新增地点，事件携带完整地点定义与一条**指向已有地点**的连接；归约时并入 `state.world` 并保留 `dynamicLocations/dynamicConnections` 叠加层，叠加层随快照与导出持久化（世界文档保持作者原始定义）。归约幂等，因此重放与快照叠加都安全；结构性守卫（id 格式/唯一、名称与描述长度、类型白名单、危险度、通行时间、连接起点存在且非自身）在提议落地前强制执行，**不设数量上限**。
- **AI 用量记账**：每次调用（成功 / 失败 / 超时 / 取消）都写一条 `RequestLog`（用量、耗时、状态、分类与脱敏摘要）；`modules/ai/usage-service` 按世界与时间线聚合成 token 口径报告，游戏页底部面板实时展示。失败调用通常没有供应商用量，只计入调用次数。
- **按任务路由**：旁白、对白、交互、记忆、NPC 决策、摘要、向量、世界生成与交易可单独覆盖模型及思考强度；所有任务仍共享同一 AI 配置的供应商、端点与密钥。
- **可选 NPC 自主决策**：世界设置启用后，对玩家当前位置的存活 NPC 发起一次独立 AI 决策。微小社会事件经过完整提议校验后自动进入规则管道，重大任务/队伍/物品/经济变化进入待确认队列，未允许事件拒绝；战斗中跳过，失败不会阻断玩家行动。
- **`favorDelta` 是专用输出字段，不是事件提议**：AI 根据本轮对话给出 NPC 对玩家好感度的变化建议（±10 内），由 store 转译成 `FAVORABILITY_CHANGED` 后走 `submitProposals` 落地（与玩家回合同 turnId、不推进 turnCount）。它**不走四级权限**——但落地前仍过 schema 校验与引用检查，失败只 warning，不回滚玩家回合。

## 7. 记忆系统（四层）

| 层 | 内容 | 约束 |
| --- | --- | --- |
| L1 权威世界状态 | 当前结构化事实（属性/任务/NPC/物品/地点/时间/阵营/规则版本） | 唯一权威来源，禁止 AI 摘要覆盖 |
| L2 事件历史 | 全部已提交事件，分级 S/A/B/C | 长期保留，不破坏性压缩；可压缩存储表示但必须可恢复可验证 |
| L3 结构化长期记忆 | MemoryRecord（含 validFrom/validUntil/status，区分确定事实/主观认知/传闻/推测/被推翻旧事实） | 冲突建版本关系（superseded），不删除 |
| L4 近期上下文与摘要 | 最近对话、当前场景、未解决问题、最近叙事风格特征 | 可滚动压缩，但关键事实必须已同步 L2/L3；摘要仅是检索辅助 |

- 检索评分：`0.30×relevance + 0.25×importance + 0.20×recency + 0.15×causalRelevance + 0.10×entityMatch`（归一化 0~1，权重可配置）。
- 倒排索引 + 结构化索引为主；向量检索为可选扩展，不作为必要依赖。
- 可选 embeddings 向量与关键词命中混合排序；提交的新记忆可在后台向配置的 OpenAI 兼容接口生成向量。旧记忆不自动回填，关闭后保持纯关键词检索。
- 定期摘要默认使用本地抽取式摘要；用户可选 AI 摘要。摘要只作检索证据，keyFacts 与来源事件仍由本地提取和校验。
- 生成叙事前执行 conflict-checker：存活/持有/任务状态/NPC 知识/位置/时间/承诺/不可逆事件八类检查；冲突时拒绝或修正输出，而非修改事实。
- 记忆按 timelineId 隔离，回档分支不泄漏未来事件。

## 8. 上下文与 Prompt 缓存

- 三段式 Prompt：稳定前缀（固定系统提示词 + 世界规则与公式 + AI 职责边界 + 输出 Schema + 叙事规范）→ 动态上下文（角色状态/场景/NPC/任务/本轮行动/检索历史/近期叙事状态）→ 输出约束（本轮 JSON 结构、允许事件类型、长度限制）。遵守各供应商对消息顺序的要求。
- **旁白 / 对白双通道（2026-10-20，默认）**：`narrativeMode = "split"` 时每回合先调用旁白通道（`narration-v1`：镜头叙述 + 事件提议 + 推荐行动），再调用对白通道（`dialogue-v1`：在场 NPC 台词 + 好感度建议）。旁白禁止引号台词与心理代言；对白禁止复述旁白、解释设定与括号动作；场景无存活 NPC 时跳过对白调用。设置页可切回 `combined`（`combined-v3`，一次调用同时产出旁白与台词，省费用但容易互相污染）。
- 两个通道各有独立稳定前缀：旁白前缀含完整世界规则与事件 Schema；对白前缀只含紧凑世界简报与台词 Schema（不把事件协议塞给对白模型）。稳定前缀做版本管理与稳定序列化；时间戳、随机 ID 等易变数据一律不放前缀。
- 本地上下文缓存键含：通道、worldId、timelineId、事件序号/状态版本、当前地点、当前任务、相关角色、规则版本、记忆索引版本、Prompt 版本；对白键额外含**本轮旁白哈希**（旁白变了，对白上下文必须失效）。任一变化即失效。本地缓存 ≠ 供应商 Prompt 缓存。
- 上下文预算默认比例：固定前缀 ≤20%、当前状态与场景 ≤15%、近期上下文 ≤25%、检索记忆 ≤30%、输出与安全余量 ≥10%。超限按既定顺序降级，仍超限则明确提示，不静默丢弃 S 级事实。
- 缓存统计口径：缓存读取 Token / 总输入 Token、缓存读取费用 / 总输入费用、实际缓存创建次数、未命中原因（供应商不提供则标记"未知"）。

## 9. 叙事系统

- `narrative-director`：每轮计算场景类型、主要冲突、角色目标、情绪强度、节奏、最近叙事形式/开场句式/感官描写/NPC 行为/剧情转折，决定本轮叙事重点与模式（11 种模式，不机械轮换）。
- `repetition-detector`：句子相似度、开场句式、环境描写、NPC 行为、剧情事件、重复奖励/任务、无进展回合检测（n-gram + 关键词重叠 + 归一化）。
- `quality-scorer`：相关性/一致性/差异性/新信息/推动冲突/人物独特性/无意义重复/文风遵循，启发式加权，调试面板展示分项。长度按世界的 150/300/500 字配置判定；`styleMatch` 用「长度 + 句长变化」，不再拿对白条数与 0~1 的比例相减。
- 反模板规则写入系统提示词（正面要求：每段落到具体物件/动作/结果、句长必须变化、开头类型轮换；负面只保留高频套话与舞台说明）。
- **本地复核按通道拆分**：`narration-guard`（去 JSON/markdown 残留、剥离引号台词与舞台说明、套话替换、空转/超长/开场重复/句首重复检测）；`dialogue-guard`（说话人存在/存活/在场/非玩家、每人一条、总数上限、复述旁白检测、与近三轮同角色台词相似度、纯动作/套话剔除）。任一对白失败不抛出主流程：旁白保留、对白由 `local-narrator` 兜底，只提示一次。
- **历史窗口接线**：store 把最近 8 条 `NarrativeEntry` 映射为 `NarrativeSample`（旁白 + 台词 + 事件类型 + 场景）传给 `aiService`；`NarrativeEntry.eventTypes` 为可选持久化字段。修前该参数从未传入，重复检测/停滞检测/导演反模板全部空转。
- 失败恢复：结构化反馈（重复 findings + 旁白复核软问题 + 最低分项）→ 局部重写（复用固定前缀）→ 最多两次质量重试；**没有可执行反馈时立即停止**，不再用相同 messages 重发；降级（缩短叙述/仅呈现已验证结果）只影响旁白，不吞对白。重试不得重复执行游戏行动。

## 10. 目标指示与新手引导

- `modules/guidance/` 是**纯推导层**：无副作用、不写状态、不入存档。输入是权威状态的只读快照，输出是 UI 派生类型（`GuidanceGoal` / `RecommendedAction`，见 data-model.md「引导派生类型」）。
  - `goal-guidance.ts`：`deriveCurrentGoal`（当前目标，含 ending/wrap_up/explore 兜底，永不返回「无内容」）、`questStageObjectives`（**回查 `QuestDefinition.stages[stage]` 对齐扁平 objectives 表**）、`sortQuestsForDisplay`（主线 > 周任务 > 支线 > 隐藏）、`matchTutorialCompletion`（事件 → 教程步骤完成判定）。
  - `action-suggester.ts`：`suggestActions`（把抽象目标翻译成可点的 `(actionType, parameters, targetIds)`，含两段式前置路径 `steps`）、`pathToward`（BFS 最短路径）。**纯本地推导，离线可用**；目标不在本区时给「先到 Y」的分段引导。兜底链保证按钮区永不空白。
- **新手教程**属本地偏好（`app/stores/tutorial.ts`，localStorage `worldloom:tutorial:<worldId>`），**不进 GameState、不参与事件溯源**：教程是「教玩家用界面」的一次性引导，不该被回档或随存档导出。老存档（`turnCount > 0`）自动视为已跳过，不打扰。
- **开场旁白**（`WorldDefinition.intro.openingNarration`）在新游戏时作为 `seq: 0` 的 `NarrativeEntry` 注入叙事流（叙事条目本就不属于权威状态，走 narrativeHistoryRepository）。
- **AI 建议选项**（`AIStoryResponse.suggestedChoices`）经 `suggestionToAction` 归一化后挂在 `NarrativeEntry.suggestedChoices`，与本地推荐合并去重（AI 项置顶）；离线时只剩本地推荐。
- 终态兜底：教程完成/跳过、任务全完成（`explore`「自由探索」）、结局触发（`ending` + 存档入口）三种情况下第一屏都有内容，不会退回空白。

## 11. 存档系统

- IndexedDB 20 个对象仓库（见 data-model.md），索引覆盖 worldId/timelineId/seq/type/actorId/任务状态/记忆类别等。
- 快照：每 25 个已提交回合 + 重大任务完成/核心角色死亡/规则修改/重大阵营变化/手动请求；恢复只回放其后事件。
- 时间线：回档创建新分支，共享历史前缀，记忆按 timelineId 隔离；回档同步恢复全部权威状态与记忆索引。
- 导入导出：完整 JSON（格式版本/世界配置/规则版本/游戏状态/事件日志/记忆/时间线/快照/叙事历史/元数据），导入前执行格式/版本/Schema/引用/数值/大小/结构八步校验并提供预览；导出排除 API Key 与敏感请求头。
- 恢复原则：不静默覆盖、不删历史、不重复执行、不混时间线、记录恢复原因与结果。

## 12. 插件子系统

详见 [plugins.md](plugins.md)。要点：

- `PluginManifest`：id/name/version/engineRange/schemaVersion/entry/permissions/extensionPoints/saveData/dependencies/conflicts。
- 11 类扩展点：actionType、eventType、formula、questCondition、narrativeHook、memoryExtractor、aiProvider、uiPanel、worldTemplate、debugTab、saveMigrator。
- 权限模型：默认最小权限；敏感能力（写事件、覆写公式、读/写记忆、调 AI、注册 UI 等）需用户在插件管理页显式授权，可撤销。
- 插件注册的行动类型必须提供纯函数 `execute(input, ctx) → ProposedEvent[]`，事件仍走统一管道；插件异常隔离，连续失败达阈值自动隔离并记录诊断。
- 插件数据存于 `pluginData` 仓库（按 pluginId 命名空间），导出按 saveData 策略处理；缺插件的存档降级加载并标记孤儿数据。
- 插件数据命名空间按 `[worldId, pluginId, key]` 隔离；旧全局记录留待用户选择目标世界后显式复制。
- 外链插件默认在不透明源 iframe 中运行；用户可单独确认可信主页面执行以启用完整 API。可信代码可直接读写宿主数据与 API Key，URL/版本授权不固定远端脚本哈希。

## 13. 性能策略

- 事件增量追加；列表分页 + 虚拟滚动；检索走索引不扫全量；快照减少重建。
- 索引/摘要预处理/大文件校验放 Web Worker（`src/workers`）。
- 验收基线：合成 5000 回合历史下检索 P95 < 200ms、状态提交 P95 < 100ms（报告注明硬件/浏览器/数据规模/测量方法，结果记入 docs/testing.md）。

## 14. 测试策略

- Vitest：规则引擎、记忆、存档、AI 输出校验、插件（fake-indexeddb + happy-dom）。
- Playwright：E2E 16 步核心流程。
- 合成夹具：`tests/fixtures` 生成 1000 回合记忆测试历史与 5000 回合性能历史；100 条模拟叙事做重复检测。
- 本机沙箱过滤 node/npm stdout：验证以退出码与脚本写入文件的结果为准。
