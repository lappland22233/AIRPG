# Worldloom Engine 实施计划

> 分阶段开发、逐步验证。每阶段结束运行该阶段测试并汇报：完成功能 / 关键文件 / 架构与数据流变化 / 测试实际结果 / 已知问题 / 未实现功能 / 下一阶段计划。

## 阶段状态

| 阶段 | 内容 | 状态 |
| --- | --- | --- |
| 0 | 工程检查与规划 | 已完成（2026-10-14） |
| 1 | 前端基础与持久化 | 已完成（2026-10-14） |
| 2 | 确定性游戏引擎 | 已完成（2026-10-14） |
| 3 | AI 接入与结构化输出 | 已完成（2026-10-14） |
| 4 | 长期记忆与上下文管理 | 已完成（2026-10-14） |
| 5 | 缓存优化与叙事质量 | 已完成（2026-10-14） |
| 6 | 存档分支与恢复 | 已完成（2026-10-14） |
| 7 | 自定义插件子系统 | 已完成（2026-10-14） |
| 8 | 完整 UI 与调试面板 | 已完成（2026-10-14） |
| 9 | 综合测试与交付 | 已完成（2026-10-14） |
| 10 | 目标指示、新手教程与周任务 | 已完成（2026-10-15） |
| 11 | 全量审查修复与两项新增能力 | 已完成（2026-10-18） |
| 12 | 全量审查跟进：世界级插件数据、AI 任务能力与结局可玩性 | 已完成（2026-10-26） |
| 13 | 核心玩法闭环：任务时限、主动技能、战斗规则与战利品 | 已实现（2026-10-27） |

## 工程检查结论（阶段 0）

- 工作区 `c:/项目/AI-RPG游戏框架` 为空目录，无既有代码/配置/数据，不存在覆盖风险。
- 环境：Windows 11 + PowerShell；Node.js 已安装（`C:\Program Files\nodejs`）；npm registry 连通（已验证 exit 0）。
- 沙箱限制：node/npm 的 stdout 被过滤，验证一律以退出码 + 脚本写入文件结果为准。
- 技术栈确定：Vue 3.5 + TypeScript strict + Vite 6 + Pinia + Vue Router 4 + IndexedDB（自研薄封装）+ Web Crypto + Vitest + Playwright；样式用 CSS Variables 主题（暗色优先），不引入 Tailwind/重型 UI 库；Schema 校验自研（不引入 ajv）；图标用 lucide-vue-next。

## 阶段 0：工程检查与规划

产出：`README.md`、`docs/architecture.md`、`docs/data-model.md`、`docs/implementation-plan.md`、`docs/plugins.md`。
验收：规划与实际结构一致，无关键架构缺口；类型契约可直接作为 `src/types` 落地依据。

## 阶段 1：前端基础与持久化

任务：

1. 搭建 Vite + Vue3 + TS strict 工程（package.json、tsconfig、vite/vitest/playwright 配置、index.html、main.ts、App.vue）。
2. 路由（**18 条**，懒加载；含 `memory-global` 与 404 兜底，2026-10-18 修正过时数字）、主题令牌（tokens/global）、AppShell 布局（顶栏 + 状态栏 + 移动端抽屉/标签栏）。
3. IndexedDB 薄封装（版本化 upgrade、事务助手、错误分类、versionchange 处理）+ 19 仓库 + Repository 层。
4. 类型落地 `src/types/*`（common/events/world/character/quests/memory/memory-input/ai/save/plugin/engine-contract）。
5. 世界创建器基础表单（模板/自由双入口、默认值、内联校验、导入导出 JSON、5 个编辑分区 + 校验面板）。
6. 多存档列表与存档元数据（SaveSlot，SaveView）。
7. 插件类型与注册表骨架（不含管理器，仅类型与权限常量）。

**实际结果（2026-10-14）**：

- `npm install` 成功（Node v24.11.1；图标库从已弃用的 lucide-vue-next 迁移到 @lucide/vue）。
- `npm run typecheck` 通过（vue-tsc，strict）。
- `npm run test` 通过：20 个单元测试（worlds 仓库 CRUD/索引、世界校验器、公式语法白名单、序列化往返、模板校验）。
- `npm run build` 通过（Vite 6 生产构建）。
- Playwright E2E 2/2 通过：模板创建世界 → 编辑保存 → 刷新恢复 → 导出 → 删除 → 导入 → 再刷新恢复。
- 关键踩坑记录：① Pinia/Vue 响应式代理（Proxy）无法被 `structuredClone` 与 IndexedDB 结构化克隆序列化（Chrome 抛 DataCloneError）——已在 `db/clone.ts` 提供 `deepClone`，并在 `BaseRepository.put/putMany` 边界统一深拷贝，编辑器草稿加载同样使用；② 本机 `C:\Windows\System32\node` 是无输出的存根，真实运行时在 `C:\Program Files\nodejs\node.exe`（npm/npx 不受影响）；③ PowerShell 管道不能直接接 npm（文档类命令），日志需重定向到文件。

验收：无需 AI 即可创建世界、保存、关闭网页、重新打开并恢复数据（Playwright 验证刷新恢复）；世界 JSON 导入导出往返一致。

## 阶段 2：确定性游戏引擎

任务：属性计算（基础/装备/临时/最终分离）、行动校验 11 步管道、事件日志与 seq 分配、事务与幂等（actionId）、任务状态机、物品与经济（交易原子性）、战斗引擎（默认公式 + 可注入 RandomSource + 种子记录）、时间引擎、公式注册表、行动类型注册表。为插件扩展点预留 hook 调用位（暂为空实现）。

**实际结果（2026-10-14）**：

- 新增 `src/modules/engine/`：formula（解析器/求值器/注册表）、random-source（种子随机 + 判定记录）、attribute-calculator、character-factory、event-catalog（30+ 类核心事件 + Schema + 权限层级）、event-type-registry、action-type-registry、core-action-types（move/talk/rest/use_item/equip/unequip/accept_quest/trade/attack/flee_combat/grant_item/investigate/grant_gold）、action-validator、transaction-engine（单事务原子提交 + 持久幂等）、quest-engine（状态机 + 目标推导 + 自定义条件注册表）、inventory-engine（交易原子性）、combat-engine（回合制 + 公式命中/暴击/伤害）、time-engine、game-state（applyEvents 归约器 + cloneGameState）、turn-pipeline（GameRuntime：提交/派生 fixpoint/事件溯源重建/spawnCharacter/startCombat）、schema-validator（自研 JSON Schema 子集）。
- 新增 8 个 Repository（events/characters/quests/items/gameStates/timelines/locations）+ events 的 sourceActionId 索引（DB_VERSION → 2）。
- `npm run typecheck` 通过；`npm run test` 56/56 通过；`npm run build` 通过；E2E 2/2 回归通过。
- 测试覆盖（对应验收清单）：属性上下限与公式、装备不重复叠加、资源不足失败且状态不变、任务前置与状态机、死亡角色不能行动、不合法事件/参数拒绝、交易原子性、actionId 幂等（会话内 + 跨会话）、同种子随机可复现、事件 seq 连续（verifyChain）、规则版本可追溯（FormulaRegistry 版本历史）。
- `src/tests/integration/local-adventure.test.ts`：20 回合脚本化完整冒险（装备→移动→交谈→接任务→战斗→拾取→交易→用药→休息→完成任务→事件溯源恢复→恢复后继续冒险），全部断言通过。
- 关键设计决策：权威状态只能由 applyEvents 从事件归约变更（AI/UI 无法直接写状态）；角色/NPC 进入世界必须经 CHARACTER_SPAWNED 事件（事件溯源完整性）；load = 空状态 + 任务实例化 + 全量事件回放（快照落地后改为快照+增量）；派生（任务目标/阶段/完成/定时事件/战斗结束）与核心事件同事务提交，fixpoint 有界（≤5 轮）；Repository 边界统一 deepClone（Vue 响应式代理不可被 IndexedDB 结构化克隆）。

验收：规则引擎单元测试全绿（属性上下限、伤害公式、装备不重复叠加、资源不足失败且状态不变、任务前置、死亡角色不能行动、不合法事件拒绝、交易原子性、actionId 幂等、同种子可复现、规则版本可追溯）；用本地测试指令完成一场不依赖 AI 的完整冒险流程（创建角色→移动→战斗→任务→奖励）。

## 阶段 3：AI 接入与结构化输出

任务：供应商配置（OpenAI 兼容适配器 + 适配器注册机制）、模型切换与 ModelProfile、请求管理（超时/取消/重试/指数退避/去重/流式 SSE 解析/错误分类）、Prompt 三段式组装初版、AIStoryResponse Schema 校验、AI 事件提议与四级权限审核、流式叙事展示、错误恢复。

**实际结果（2026-10-14）**：

- 新增 `src/modules/ai/`：providers（openai-compatible 适配器 + adapter-registry）、sse-parser（增量 SSE 解析 + 用量归一化）、error-classifier（16 类错误分类 + 密钥脱敏 + 可读提示）、request-manager（超时/取消/指数退避+抖动/有限重试/请求去重）、secure-config（密钥内存/本地策略 + 掩码 + 导出剔除）、output-schema（AIStoryResponse 严格 Schema + JSON 提取）、output-validator（Schema→引用存在性→NPC 载荷引用→任务引用→四级权限分级）、prompt-builder（三段式 Prompt + 稳定前缀哈希 + PROMPT_VERSION）、ai-service（编排：组装→请求→解析→校验→请求日志持久化）。
- 新增 Repository：aiConfigs、requestLogs；新增 `AiSettingsView`（/settings/ai）：服务商/模型/Base URL/密钥（内存或本地）/超时/温度/Top P/流式/JSON 模式/上下文窗口/缓存能力配置 + 连接测试 + 删除确认；设置页增加入口。
- `npm run typecheck` 通过；`npm run test` **105/105 通过**；`npm run build` 通过；E2E **3/3 通过**（含 AI 配置新建→保存→掩码显示→删除全流程）。
- Mock API 测试覆盖：非流式/流式生成、401/400/空内容/超时/取消、重试与退避、去重、稳定前缀不含时间戳、非法事件（未登记类型/载荷不符/引用不存在/不可逆被规则禁止）被拒绝且不改变状态、缓存用量字段缺失时为 undefined（未知）。
- 关键设计：AI 提议事件必须经 output-validator 四级权限 + 回合管道结算后才生效；请求日志持久化（Token/缓存/耗时/重试/质量分字段预留）；错误信息脱敏（sk-*/Bearer 模式 + 用户密钥比对）。

验收：Mock API 测试下 AI 能基于真实状态生成叙事；非法事件（不存在对象、NPC 不具备知识、违反规则）被拒绝且不改变状态；流式输出可中断；错误分类覆盖 400/401/403/404/429/5xx/超时/CORS。

## 阶段 4：长期记忆与上下文管理

任务：四层记忆落地（事件历史分级、MemoryRecord 抽取与版本化、RecentContext 滚动、摘要生成与校验）、倒排索引与检索评分、conflict-checker 八项检查、上下文预算分配与超限降级、记忆查看界面。

**实际结果（2026-10-14）**：

- 新增 `src/modules/memory/`：memory-extractors（8 类核心抽取规则：死亡/任务/承诺/唯一物品/阵营/关系/NPC 知识/S-A 级剧情）、memory-index（内存索引 + 主体/类别结构化索引 + 版本号）、inverted-index（中文二字滑窗 + 英文分词）、retrieval-engine（五维加权评分 + TopK + 排除原因）、memory-service（提交后抽取 + 冲突 supersede 版本化 + 检索入口 + 摘要持久化）、summarizer（抽取式摘要 + S 级不丢失校验）、consistency-checker（事件链 seq 连续/状态机/数量/知识追溯/取代关系）、conflict-checker（八项检查）。
- 新增 Repository：memories、summaries；新增 `MemoryView`（/memory）：关键词/实体检索、评分构成展开、被排除记忆及原因、索引版本、完整性检查。
- `turn-pipeline` 增加 `onAfterCommit` 钩子（记忆抽取等外围关注点，异常隔离不影响已提交状态）；`ai-service` 接入记忆检索 + `context-builder`（预算分配 + 超限降级：删冗余环境描写→缩短对话→降低低重要性记忆注入→保留 S 级与场景相关记忆→仍超限明确告警）。
- `npm run typecheck` 通过；`npm run test` **123/123 通过**；`npm run build` 通过；E2E 3/3 通过。
- 合成 1000 回合历史测试（`src/tests/fixtures/synthetic-history.ts`）：S 级记忆全部抽取且可追溯；检索返回死亡/承诺/任务相关关键记忆；检索候选集有界（不扫描全量）；每轮注入 ≤ TopK（12）条；摘要 S 级不丢失且引用可验证；引用不存在事件时摘要校验失败。
- 冲突检查测试：死亡角色对话被拒绝、AI 声明任务状态被要求修正、不可逆提议与世界规则冲突被拒绝、正常叙事无冲突。
- 已知限制（如实说明）：RecentContext 滚动压缩与"旧内容摘要化"降级步骤为部分实现（近期上下文本阶段传空串，阶段 8 叙事流接入后启用）；向量检索未实现（设计上为可选扩展，核心不依赖）。

验收：合成 1000 回合历史测试（S 级不丢失、死亡角色不复活、秘密不泄露、旧事实取代保留来源、检索返回相关关键事件、每轮不注入全部历史）；冲突检查拒绝与权威事实冲突的输出。

## 阶段 5：缓存优化与叙事质量

任务：稳定前缀版本管理与稳定序列化、供应商缓存参数适配、Token/缓存/费用统计（缺失显示未知）、本地上下文缓存键与失效、叙事导演、重复检测器、质量评分、有限质量重试（默认最多 2 次）、剧情停滞检测。

验收：Mock 缓存测试（前缀一致、动态变化不误复用、规则/索引版本变更失效、模型切换统计不混淆、无缓存模型可运行、缓存 Token 缺失显示未知）；100 条模拟叙事重复检测（识别重复、不误判常见词、停滞可识别）；调试面板可观察全部统计。

**实际结果（2026-10-14）**：

- 新增 `src/modules/narrative/`：repetition-detector（7 类检测：完全重复 / 近重复 n-gram Jaccard / 开场句式 / 环境描写 / NPC 行为 / 剧情事件 / 无进展，含结构化反馈生成）、stagnation-detector（连续无状态变化回合 + 破局建议）、quality-scorer（8 分项启发式加权，明确声明非客观文学测量）、narrative-director（叙事状态计算 + 11 种模式选择 + 反模板指令 + 决策理由）、retry-manager（质量重试与网络重试分离，默认最多 2 次，耗尽后降级：缩短叙述 / 仅呈现已验证结果）、style-controller（叙事配置 → 文风指令）。
- 新增 `src/modules/ai/cache-manager.ts`：本地上下文缓存（键含 world/timeline/状态版本/地点/任务/角色/规则版本/记忆索引版本/Prompt 版本，LRU + 世界维度失效）、ProviderCacheTracker（命中口径 = 缓存读取 / 总输入，供应商未报告缓存字段时为 null 即"未知"）、cacheParamsFor（按能力透传）；`token-stats.ts`：价格未配置 known=false（不显示为 0）、区分普通输入/缓存输入/输出、汇总与命中口径。
- `ai-service` 全流程接入：叙事导演 → 记忆检索 → 上下文组装（预算/降级/风格/导演指令）→ 本地缓存 → 模型调用（网络重试）→ 解析 → 校验 → 冲突检查 → 重复检测 → 质量评分 → 有限质量重试（仅重跑草稿并追加结构化反馈，复用稳定前缀）→ 降级 → 用量/费用/质量分写入日志。
- `npm run typecheck` 通过；`npm run test` **157/157 通过**；`npm run build` 通过；E2E 3/3 通过。
- 测试覆盖：100+ 模拟叙事（8 类场景，含"合理重复固定术语 / 同一事件不同演绎 / 正常推进"不误判）；100 条连续正常叙事重复度 < 0.5；停滞检测；质量评分在冲突/重复时降至不达标；导演模式选择（交谈→对话/情绪、攻击→战斗、连续探索→氛围）；质量重试首次不达标后重试并复用反馈、耗尽后降级 facts_only；缓存键依赖变化即失效、LRU 淘汰、世界失效；缓存命中率未知口径；费用三分类。
- 已知限制（如实说明）：近期上下文（RecentContext）摘要段注入尚未启用（阶段 8 叙事流接入后补齐）；停滞检测在生成阶段的事件类型基于行动类型近似，提交后的真实事件类型由回合管道提供。

## 阶段 6：存档分支与恢复

任务：快照（25 回合 + 重大事件 + 手动）、时间线分支与回档、存档迁移链、完整性校验（seq 连续/引用存在/状态机合法/知识可追溯）、损坏恢复与诊断、导入导出全量 SaveFile（八步校验 + 预览 + 分块导入）。

验收：回档后全部关键状态一致（含 NPC 认知与记忆索引）；分支互不污染、不泄漏未来事件；导出不含 API Key；损坏文件被拒且不影响现有存档；5000 回合合成历史下检索 P95 < 200ms、状态提交 P95 < 100ms（结果与硬件/浏览器/测量方法记入 docs/testing.md）。

**实际结果（2026-10-14）**：

- 新增 `src/modules/save/`：save-format（ENGINE_VERSION/SAVE_FORMAT_VERSION=1 + SaveMigrator 注册与逐级迁移链）、save-validator（八步校验：JSON → 结构/formatVersion 迁移 → 必需区块 → checksum → 世界定义 → 事件链/时间线归属 → 记忆/摘要引用 → 状态反序列化与一致性）、snapshot-manager（周期/重大事件/手动策略 + 触发判定 + 折叠到回合管道的挂载）、timeline-manager（回档、分支、turnCount 推导、状态落库）、integrity-service（完整性检查/损坏诊断/截断修复）、save-service（收集/导出/分块导入/门面）。
- 新增 Repository：snapshots、narrativeHistory；补全 index 导出（memories/summaries/snapshots/narrativeHistory）。
- `GameRuntime.load` 接入快照：选取不晚于 maxSeq 且 checksum 有效的最近快照 + 增量事件回放；无有效快照时回退全量回放（快照损坏自动跳过）。
- 类型扩展：BranchOptions / RollbackResult / SaveDiagnostics / ImportOptions / SaveImportResult。
- `SaveView` 重做：时间线列表（主/分支）、快照表、指定 seq 回档/分支、手动快照、导出（下载 JSON）、导入（校验预览 + 确认 + 分块）、完整性检查与修复、诊断明细展示。
- `npm run typecheck` 通过；`npm run test` **173/173 通过**（新增 save-format 4 + snapshot-manager 3 + save-system 7 + perf 2）；`npm run build` 通过；Playwright E2E 3/3 回归通过。
- 测试覆盖（对应验收）：回档后状态与 NPC 认知一致、引用被删事件的记忆被移除且保留记忆来源有效、分支只含 ≤ 分支点事件且父时间线不受影响、导出不含 API Key、篡改/损坏文件被拒且不影响现有存档、导入重命名副本后状态一致、seq 断裂被定位并修复截断、损坏快照加载时跳过。
- 性能（`src/tests/performance/save-perf.test.ts`，详见 `docs/testing.md`）：5000 回合合成历史检索 P95 ≈ 0.05–0.08ms（阈值 200ms）；30 回合状态提交 P95 ≈ 1.8–2.5ms（阈值 100ms）。环境 Windows 11 + Node v24 + fake-indexeddb（内存）。
- 关键设计：回档 = 截断事件 + 删除其后快照/叙事/派生记忆 + 由保留事件推导 turnCount + 事件溯源重建并落库；分支 = 新时间线，复制 ≤ branchFromSeq 事件（重分配事件 ID，保留 seq）与其派生记忆/摘要，不复制快照；导入 = 世界冲突重命名 + 事件/时间线 ID 重映射 + 分块写入 + 每时间线重建状态头。
- 已知限制（如实说明）：① 实体文档（characters/quests/items）以领域 ID 为主键，父时间线与分支共存时同一实体的查询缓存会相互覆盖——权威状态为事件溯源，不受影响（`GameRuntime.load` 只读事件日志重建）；② `memoryService` 为进程内单例索引，回档/切换时间线后需由调用方重新 `load`（`SaveView` 已处理）；③ 导入暂不含插件数据（pluginData 策略随阶段 7 落地）。

## 阶段 7：自定义插件子系统

任务：manifest 解析与校验（semver 范围/兼容性）、PluginRegistry 11 类扩展点、PluginApi 门面与权限强制执行、PluginManager 生命周期（安装/启用/停用/卸载/升级 + 异常隔离阈值）、PluginStorage、插件管理界面（授权/撤销）、内置示例插件（规则扩展包 + UI 面板）、插件自动化测试、`docs/plugins.md`。

验收：示例插件真实生效（新行动类型走统一管道产出事件、UI 面板渲染）；越权调用被拒绝；插件抛异常被隔离不影响游戏；卸载后扩展点干净回滚；插件数据随存档导出/导入；缺插件存档降级加载并提示。

**实际结果（2026-10-14）**：

- 新增 `src/modules/plugin/`：manifest（解析/校验 + semver 范围 + 引擎兼容）、plugin-api（PluginApi 门面 + 权限强制执行 + 异常隔离包装）、plugin-manager（安装/启用/停用/卸载/升级/授权/隔离 + 诊断日志）、plugin-storage（命名空间存储）、ui-registry（UI 面板/调试标签/组件映射）、builtin（示例炼金扩展包）。
- 扩展点注册设施：`plugin-reducer-registry`（插件事件归约器）、`narrative-hooks`（叙事钩子 + 隔离运行）、`memory-extractor-registry`（记忆抽取器）、`ui-registry`（面板/标签/组件）；并为既有注册表补齐 `unregister`（actionType/eventType/adapter/worldTemplate/narrativeHook/memoryExtractor/formula 还原），保证卸载干净回滚。
- 内置示例插件「炼金扩展包」：`brew_elixir` 行动（走统一管道：金币成本核心事件 + `PLUGIN:ELIXIR_BREWED` 插件事件）、插件事件归约器写入角色状态效果、任务条件、记忆抽取器、叙事钩子、调试标签，以及授权后注册的公式覆写与 UI 面板（权限不足时 setup 内 `hasPermission` 守卫跳过）。
- 存档集成：导出按插件 `saveData` 策略处理（included 导出 / excluded·redacted 丢弃），导入写回 `pluginData` 并对缺少插件的条目给出警告（孤儿数据保留）；`applyEvent` 对未注册的 `PLUGIN:` 事件静默忽略 → 缺插件存档降级加载。
- UI：`PluginView`（/plugins）替换占位页：安装内置插件、启用/停用/卸载/恢复、敏感权限授权/撤销、诊断与日志；`main.ts` 启动时加载并恢复启用插件。
- `npm run typecheck` 通过；`npm run test` **188/188 通过**（新增 manifest 7 + plugin-api 3 + plugin-system 5）；`npm run build` 通过。
- 关键设计：一切插件能力经 PluginApi 门面且按声明权限强制（未声明 → `PluginPermissionError`）；每个注册返回 Disposable，停用时统一回滚；插件事件必须以 `PLUGIN:` 前缀且由插件归约器写入状态；插件运行异常（行动/归约器/钩子）被隔离并计数，达阈值自动 `isolated`。
- 已知限制（如实说明）：① 外链 `.js` 插件入口需浏览器动态 import，当前仅内置模块（`builtin:<key>`）在测试环境可用；② `redacted` 策略缺少插件提供的脱敏函数时整块丢弃（不导出）；③ 升级的插件数据迁移依赖插件自身 `saveMigrator`。

## 阶段 8：完整 UI 与调试面板

任务：游戏三栏主界面（叙事流虚拟滚动、行动输入、AI 状态/停止/重试）、角色/背包/任务/地图/关系/日志/记忆页面、世界编辑器完整化、模型与上下文设置、插件管理入口、调试面板 11 标签；响应式（移动端抽屉+标签）；Web Design Guidelines 审查与整改。

验收：全部页面可用、无空壳按钮；键盘操作与空/错误/加载状态完备；对比度 ≥ 4.5:1；prefers-reduced-motion 降级。

**实际结果（2026-10-14）**：

- 新增游戏 Store `src/app/stores/game.ts`：加载/开始游戏、提交行动、离线本地叙事（可选 AI 叙事，配置存在时用 ai-service 生成并支持停止/重试）、记忆抽取挂载、自动快照、只读状态映射。
- 新增本地叙事器 `src/modules/narrative/local-narrator.ts`：由已提交事件生成中文叙述与对话，保证离线可玩。
- 游戏三栏主界面 `GameView`：左栏场景/状态/任务/快捷导航，中栏叙事流（含 AI 状态/停止/重试），右栏行动面板（移动/交谈/战斗/休息/接受任务/调查/使用物品/自定义插件行动）+ 插件 UI 面板宿主。
- 子页面：`CharacterView` / `InventoryView` / `QuestView` / `MapView` / `RelationshipsView` / `JournalView`（叙事流 + 事件日志）、`MemoryView`（沿用）；`AppShell` 增加子页面「返回冒险」入口。
- 调试面板 `DebugView`：11 标签（概览/事件日志/状态/任务/物品/记忆/检索/请求日志/缓存/插件/性能与规则）。
- 插件管理页 `PluginView`（阶段 7）接入路由；路由表全部指向真实视图，占位页仅用于 404。
- 响应式：三栏在 ≤1080px 降为单栏；沿用 CSS Variables 主题与 `prefers-reduced-motion` 降级。
- `npm run typecheck` 通过；`npm run build` 通过；Playwright E2E **4/4 通过**（新增游戏三栏界面与子页面流程）。
- 已知限制（如实说明）：本版本游戏循环提交玩家结构化行动；AI 叙事可生成，但 AI 提议事件不自动进入回合管道（详见 docs/known-limitations.md）。

## 阶段 9：综合测试与交付

任务：全量测试（typecheck/unit/integration/e2e）、长历史压力测试、导入导出与 AI 异常模拟、密钥泄漏检查（导出文件扫描）、重复提交检查、文档收尾（README/部署说明/troubleshooting/testing/已知限制清单）。

验收：`npm run typecheck / build / test` 全绿；Playwright E2E 16 步核心流程通过；部署方式与限制明确；交付内容与实际实现一致。

**实际结果（2026-10-14）**：

- 全量测试：`npm run typecheck` 通过；`npm run test` **192 通过**（25 个测试文件）；`npm run build` 通过；Playwright E2E **4/4 通过**（覆盖世界创建/编辑/持久化/导入导出、AI 配置、游戏三栏界面与子页面；核心流程步骤合计 16 步）。
- 长历史压力：`src/tests/performance/save-perf.test.ts`（5000 回合合成历史检索 P95 ≈ 0.05–0.8ms；30 回合状态提交 P95 ≈ 1.8–11ms，均低于阈值）；结果与方法记入 `docs/testing.md`。
- 导入导出与 AI 异常模拟：存档系统集成测试覆盖篡改/损坏拒绝、ID 冲突重命名、分块导入；AI 层单测覆盖 400/401/403/404/429/5xx/超时/CORS 分类与重试退避。
- 密钥泄漏检查：`src/tests/integration/save-security.test.ts` —— 埋入 API Key 与 `Authorization: Bearer` 后，导出 JSON 不含密钥、认证头或 `aiConfigs` 区块，且导出仍通过八步校验。
- 重复提交检查：引擎幂等测试（同 actionId 会话内 + 跨会话）与回合管道 seq 连续性测试。
- 文档收尾：更新 `README.md`（子系统、目录、部署、测试命令、状态）；新增 `docs/troubleshooting.md`（存储/存档/AI/插件/构建）与 `docs/known-limitations.md`（已知限制清单）；`docs/plugins.md`、`docs/testing.md` 同步更新。
- 交付一致性：README/docs 描述与实际实现核对一致；未实现事项在 known-limitations 如实列出。

**项目状态：阶段 0–9 全部完成，v0.1.0。**

## 阶段 10：目标指示、新手教程与周任务（可玩性）

**背景**：阶段 9 交付后实测发现「开局不知道干什么」——新游戏第一屏叙事流为空、只有一句硬编码占位；世界观描述、任务目标、下一步行动全都不呈现。本阶段系统性补上「目标感」。

任务：

1. **目标指示**（`modules/guidance/` 纯推导层）：常驻「当前目标」卡 + 顶栏 chip；推荐下一步行动按钮（纯本地推导、离线可用）；AI 建议选项（`suggestedChoices`）接入 UI；任务面板改造（主线置顶、当前阶段高亮、进度条、目标地点/NPC 跳转）。
2. **新手教程**（预设世界）：开场旁白注入叙事流 + 分步引导卡（完成条件由事件判定，可跳过）；进度存 localStorage 本地偏好，不进存档。
3. **周任务**（按游戏时间刷新）：世界候选池 + 自动派生兜底；周期可配置（默认 7 游戏日）跨周作废；给奖励并参与结局判定。
4. **引擎级修复**：AI 提议事件按四级权限分级落地（此前只校验不落地）；`endingInfluences` 真正参与结局选择（此前是死字段）。
5. **既有缺陷修复**：`load()` 兜底 turnCount 被伪行动污染；`transaction.commit` 全量覆盖状态头丢字段。

验收：`npm run typecheck / test / e2e` 全绿；新游戏第一屏同时呈现开场旁白、当前目标卡、推荐行动、教程引导卡；跳过教程后不再出现；跨周刷新并作废未完成周任务；AI 提议落地后 `load()` 重建状态一致；旧存档（缺全部新字段）加载与续玩正常。

**实际结果（2026-10-15）**：

- 契约先行：`docs/data-model.md` 新增「开局引导与周任务候选池」「引导派生类型（不入存档）」「AI 提议落地」三节，并修正 `SerializedGameState` 缺 `items`/`locations` 的文档失真。
- 目标指示：`deriveCurrentGoal` 四级兜底（objective → wrap_up → explore → ending），任务排序主线 > 周任务 > 支线、`hidden` 永不进入指引；`suggestActions` 把 kill/collect/talk/reach/custom 逐类型翻译成可点行动，目标不在本区时给两段式前置路径；兜底链保证推荐区永不空白。
- 新手教程：灰鸦港 4 步 / 霓虹深渊 3 步，完成条件由 `matchTutorialCompletion` 从提交事件判定；老存档（`turnCount > 0`）自动视为已跳过。
- 周任务：`weekly-quest-engine` 用 FNV-1a 纯整数哈希做确定性抽取（**禁 `Math.random`**，保证重放一致）；动态定义内联进 `QuestState.weeklyDefinition` 并随 `WEEKLY_QUEST_ASSIGNED` 载荷固化（`SerializedGameState` 不含 world，快照恢复后 `world.quests` 里的动态定义会丢）；到期作废落 `active → abandoned`，不产出惩罚事件。
- 结局：`endingSelection` 支持 `first_match` / `influence_weighted`，加权权重 `{main:3, side:2, hidden:2, weekly:1}`；**全零分退化为声明顺序，与旧「取第一条满足」逐位一致**（专项测试用旧算法做 oracle 比对）。
- 引擎级修复：AI 提议事件按四级权限分级落地（`submitProposals` 与 `submit` 共用归约/派生/提交路径，差异仅「不走 validateAction/execute、不推进 turnCount、`source: "ai_proposal"`」）；`confirm` 级走独立 `aiProposals` 仓库待确认。顺带修掉两个既有缺陷：`load()` 兜底 `turnCount` 被伪行动污染、`transaction.commit` 全量覆盖状态头丢 `lastSnapshotId`；删除死代码 `persistAll()`。
- **实测抓到并修复的静默失败**：`accept_quest` 推荐行动把任务 id 放进 `targetIds`，被 `action-validator` 第 4 步（只接受角色/地点 id）以 `target_not_found` 拒绝——「接受任务」按钮点了没反应、教程永远停在第 1 步。已修并加两条回归断言。
- 验证：`npm run typecheck` 通过；`npm run test` **328 通过**（41 文件）；`npm run build` 通过；Playwright E2E **7 通过**（4 spec）。

## 阶段 11：全量审查修复与两项新增能力（2026-10-18）

审查报告见 `docs/review-2026-10-18.md`（含逐项修复状态表 §8）。本阶段的产出：

1. **审查修复**：P0（AI 提议复核统一强度 + 归约层钳制）、P1（装备守卫 / 导入校验试重放与回滚 / 提交串行化与条件回退 / 派生纯函数化 / 外链插件 iframe 真沙箱 / 密钥只存 IndexedDB / 回档清提议）、P2（任务解锁事件、回合数推导合并、行动幂等与防连点、归约失败逐条剔除、知识可达性、冲突检查实化、缓存键与脱敏）、P3（重复实现合并、视图分层收口、CSP 与构建加固、文档对齐）。
2. **AI 动态新增地点**：新事件 `LOCATION_ADDED`（auto 层级），地点随剧情生长、必须带连接、随快照与导出持久化。
3. **AI 调用记录与 token 面板**：失败调用也写日志；游戏页底部实时显示本局 token 消耗（含按模型分组与最近调用明细）。

## 阶段 12：全量审查跟进（2026-10-26）

审查报告见 [docs/review-2026-10-26.md](review-2026-10-26.md)。本阶段完成：

1. 插件数据从全局命名空间改为按世界隔离；IndexedDB v4 与存档格式 v2 向前迁移；旧全局插件数据由玩家指定世界后复制，旧副本可单独清理。
2. 外链插件保留默认 iframe 沙箱，并增加明确确认后的可信主页面模式；文档与确认界面说明同 URL 同版本代码未做哈希固定。
3. AI 配置支持逐任务模型/思考强度路由；可选 AI 事件摘要与 embeddings 检索；NPC 自主行动由世界设置控制并经事件守卫/确认队列。
4. 修复结局触发后锁定行动的问题；修复 NPC 自主重大事件因通用校验标为 `allowed: false` 而未进入确认队列的问题。
5. README、数据模型、插件指南、已知限制与测试记录同步更新。

**实际验证**：`npm run typecheck`、`npm run build` 通过；Vitest **76 个测试文件 / 597 个用例通过**；Playwright **12/12 通过（7 spec）**。运行环境初次未安装 Chromium 且默认阻止回环监听；临时安装浏览器并开放本地预览权限后完成 E2E。

## 阶段 13：核心玩法闭环（2026-10-27）

1. 普通任务按接受后的探索行动计时；最后行动的 AI 后续批次仍可完成任务。可重复任务重新接受时重置进度与期限。
2. 增加初始主动技能配置、扣费、本人行动冷却、目标校验和临时效果；旧角色可以显式领取世界配置的初始技能。
3. 接入三种行动顺序、多 AP、防御、撤退、投降、致死与击倒；战斗检查点和随机状态支持刷新与存档恢复。
4. 自动、确认和手动拾取均有实际结算；未领取的奖励在原地点保留。存档格式升至 v3，v1/v2 可迁移。
5. 同步目标台账与已知限制；完整验证结果见 [testing.md](testing.md)。

**实际验证**：类型检查及生产构建通过；Vitest **84 个测试文件 / 679 个用例通过**；Playwright 使用系统 Chromium **13/13 通过（8 spec）**。

## 每阶段验证命令

```bash
npm run typecheck
npm run test
npm run build          # 阶段 1 起
npx playwright test    # 阶段 1 起（E2E）
```

沙箱注意：stdout 被过滤时，用退出码与结果文件判断成败（例如 `npm run test > report.txt 2>&1; echo "EXIT=$LASTEXITCODE"` 后读取 report.txt）。
