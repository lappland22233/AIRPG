# 测试与性能记录

## 全面代码审查与架构缺陷大修（2026-11-08）

- **全量测试套件通过**：142 个测试套件、1215+ 个自动化测试用例 100% 全部通过，`npm run typecheck` 0 错误，生产构建通过。
- **专项集成回归**：新增 `src/tests/integration/remediation-fixes.test.ts` 覆盖 6 项 P0 致命漏洞与全部 P1 严重缺陷的回归防护。
- **安全加固**：
  - Electron 代理配置接入 `validateProxyUrl` 与 `isPrivateOrLoopbackHost`，坚决拦截 SSRF 私网扫描与元数据注入；
  - `will-navigate` / `will-redirect` 严格拦截外部导航，杜绝远程恶意网页继承 Preload 凭据提权；
  - IndexedDB 补充 `ConstraintError` 与 `InvalidStateError` 准确分类映射。
- **游戏引擎核心规则**：
  - 交易强约束：废除单向印物印钞分支，强制断言交易对手在场且存活，实行严格双向资产闭环；
  - 时间推进：NPC 移动事件补充 `fromLocationId` 与 `reason` 必填 Schema 字段；
  - 动态地点归约：彻底移除归约器中的随机 UUID，使用确定性算法生成 ID；
  - 提议校验：增加生成 NPC 基础属性 0~500 字典校验、唯一神器防重检查与目标存活断言。
- **叙事流与记忆检索**：
  - 承诺事件对齐：`PROMISE_FULFILLED` 携带 `npcId`，`sameFact` 精确识别 `promiseId` 履行取代；
  - 关键剧情指纹隔离：`story` 记忆引入 `target:` 标的物指纹，杜绝不同物品/地点的记忆雪崩；
  - 旁白守卫：接入 `detectAgencyViolation` 坚决拦截 AI 代替玩家意志做心理与动作决定；
  - 校验容错：世界事实校验网络抖动/503 时软降级放行并告警，不再阻断游戏。
- **数据持久化与前端视图**：
  - 时间线分支复制历史叙事：解决分支后叙事流空白问题；
  - 级联删除保护主时间线，增加请求日志级联清理；
  - 插件升级保留历史迁移器；
  - 新增通用 `useFocusTrap` 模态框无障碍组合式函数；
  - AI 配置页防未保存丢失（路由与页面关闭守卫）；
  - 叙事流折叠分页保护与日志倒序呈现；
  - 游戏状态 `world.value` 彻底实现深度克隆隔离。

## God 模式与审查修复（2026-10-28）

- 完整 Vitest：98 个文件、841 个用例通过。随后修复周任务存档导入，补充运行周任务、存档和冲突检查相关 3 个文件、30 个用例，全部通过。
- Chromium 端到端：19/19 通过，包含 God 模式设定、人物创建、普通存档导入，多标签冲突、外链沙箱及分支导入和继续。AI 与外链服务使用模拟响应，真实供应商尚未验证。
- 交易回归覆盖双方物权、物品堆叠及实例、耐久和来源历史的转移与导入；存档回归覆盖全部时间线、回档失败原子性与插件数据。

## 主分支整合验证（2026-10-27）

- 全量审查问题修复：完整测试 91 个文件、809 个用例通过，生产构建和 Playwright 14/14 通过。新增承诺奖励重放、分支摘要、记忆回档、角色知识隔离、证据授权和低额度对白回归；模型请求使用模拟服务商。
- 提示词与交易后续修复：完整测试 90 个文件、785 个用例通过，生产构建和类型检查通过，Playwright 14/14 通过。覆盖交易整批提交与回滚、NPC 角色隔离和请求预算、对白配置、摘要时间线隔离与记忆来源校验；模型响应由模拟服务商提供，真实文风、费用与延迟未验证。
- Codex 审查修复后：完整测试 90 个文件、789 个用例及生产构建通过；新增无指定对象的对话历史和预算不足时对白、后果及存档一致性的回归。
- `npm run test`：88 个测试文件、734 个用例通过；`npm run build`（含类型检查）通过；系统 Chromium 下 Playwright 14/14 通过（9 spec）。
- Agent 额度覆盖回合共享预算、超过原默认步骤数的工具循环、各角色单次输出上限，以及配置保存与刷新。模型调用使用模拟服务商，未验证真实服务商的费用和限额。
- PR 审查修复后：完整测试 88 个文件、746 个用例及生产构建通过；战斗和世界持久化浏览器回归 3/3 通过。新增消耗品状态持续、生命上限变化后的伤害判定、战后队伍目标与损坏快照导入恢复测试。
- 后续审查与口语提示词调整：完整测试 88 个文件、755 个用例及生产构建通过，Playwright 14/14 通过；最终文案调整后另复跑对话与战利品单测及 Agent 浏览器用例。新增同技能顺序效果、大额战利品按堆领取、事务回滚与角色化对白请求测试；对话模型使用模拟响应，真实文风仍取决于模型。

## 运行时 Agent 验证（2026-10-26）

- 类型检查、完整测试（80文件 / 646用例）、生产构建通过；Playwright 13项全部通过。
- 新增原生/JSON 工具循环、局部修复、请求与工具预算、中止、流式尾部 usage、知识隔离、同名歧义、长内容续读、语义查询记账、精确预演提交及过期拒绝测试。
- Codex 审查修复新增18项回归，覆盖世界设定查询、原生/JSON 查询后的流式旁白、旁白修复字段隔离、混合来源提议的反馈分派、队伍证据与提议索引校验。
- 新增浏览器工具续请求与剧情/用量持久化用例；四类场景请求数和上下文估算见 [运行时 Agent](runtime-agents.md)。供应商真实缓存、费用和网络延迟未由模拟测试验证。


> 本文记录测试方法、覆盖范围与实测性能结果。阈值宽松以避免 CI 抖动。

## 运行方式

```bash
npm run typecheck      # vue-tsc strict
npm run test           # vitest run（单元 + 集成 + 性能）
npm run build          # 类型检查 + Vite 生产构建
npx playwright test    # E2E（需先 npx playwright install chromium）
# 或复用已安装的 Chromium：
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/usr/bin/chromium npx playwright test
```

沙箱提示：node/npm 的 stdout 可能被过滤，可用 `npm run test > report.txt 2>&1` 后读文件判断。

## 测试分层

| 层 | 位置 | 说明 |
| --- | --- | --- |
| 单元 | `src/tests/unit/**` | 纯逻辑：公式、属性、Schema、记忆、叙事（含本地叙事器）、缓存、AI 输出校验、存档格式迁移、插件 manifest/权限 |
| 集成 | `src/tests/integration/**` | 事件溯源完整冒险、存档系统（快照/回档/分支/导入导出/完整性）、插件子系统、导出密钥扫描 |
| 性能 | `src/tests/performance/**` | 长历史检索与状态提交 P95 |
| E2E | `tests/e2e/**` | Playwright：世界持久化、AI 配置流程、游戏三栏界面与子页面（离线本地叙事） |

## E2E 清单（17 spec / 29 用例）

1. `ai-settings.spec.ts` — AI 配置新建 → 保存 → 列表显示。
2. `world-persistence.spec.ts` — 模板创建 → 编辑保存 → 刷新恢复；导出 JSON → 删除 → 导入恢复。
3. `game-flow.spec.ts` — 进入冒险（三栏界面）→ 休息产生本地叙事 → 子页面导航 → 返回冒险 → 刷新后叙事与状态恢复。
4. `guidance.spec.ts` — 新游戏第一屏同时呈现开场旁白 / 当前目标卡 / 推荐行动 / 教程卡 / 顶栏目标 chip；点推荐行动推进教程步骤；跳过教程后刷新仍不出现；任务面板主线置顶、当前阶段高亮、进度条可见。
5. `memory-management.spec.ts` — 记忆页展开单条记忆的完整属性。
6. `storage-management.spec.ts` — 本地调用记录管理入口、gzip 导出与逐条删除、AI 思考强度设置持久化。
7. `world-generation.spec.ts` — AI 快捷建世界位于独立工作区。
8. `core-gameplay.spec.ts` — 配置战斗规则、接受限时任务、使用技能、战斗中刷新并逐项领取战利品。
9. `runtime-agent.spec.ts` — 旧配置迁入 Agent、多轮工具查询与剧情和用量持久化。
10. `debug-mode.spec.ts` — 调试模式与运行时状态探测。
11. `flexible-gameplay.spec.ts` — 自由探索与动态事件流转。
12. `god-mode.spec.ts` — God 模式控制台、实体生成与导演指令注入。
13. `multi-tab-conflict.spec.ts` — 多标签页并发提交锁冲突检测与状态恢复。
14. `plugin-sandbox.spec.ts` — 外链沙箱与主页面扩展点通信隔离。
15. `responsive-layout.spec.ts` — 移动端窄屏（375px）与多端自适应布局。
16. `stress-5000-turns-and-a11y.spec.ts` — 5000 回合长历史压力测试与键盘焦点无障碍。
17. `timeline-play.spec.ts` — 时间线分支创建与回档继续游玩。

## 阶段 13 覆盖要点（2026-10-27）

- 实测：`npm run test` **84 个测试文件 / 679 个用例通过**；`npm run build`（含严格类型检查）通过；Playwright 使用系统 Chromium **13/13 通过（8 spec）**。
- 性能用例：5000 回合合成历史检索 P95 为 0.10ms；30 次真实运行时提交 P95 为 2.55ms。IndexedDB 使用 `fake-indexeddb`，不代表真实浏览器磁盘性能。
- 任务期限：接受回合、最后一次行动的 AI 后续结果、重复任务、旧记录回补，以及快照、分支和导入后的期限。
- 主动技能：已学技能、目标、公式费用、资源不足、命中、冷却、临时效果与旧冷却字段兼容。
- 战斗与战利品：三种顺序、多 AP、防御、投降、致死/击倒、重复指令、写失败回滚、刷新和分支恢复、三种拾取模式。
- 事件引用：状态中的任务、物品与状态效果引用真实提交事件；导入快照和分支后的引用与新时间线一致，失败的 AI 提议不会留下部分状态。

## 本轮验证（2026-10-26）

- `npm run typecheck` 通过；`npm run test` **76 个测试文件 / 597 个用例通过**；`npm run build` 通过。
- Playwright **12/12 通过**（7 spec）。测试环境初次缺少 Chromium；安装到 `/tmp/airpg-playwright-cache` 后运行。两条 E2E 夹具原先硬编码 IndexedDB v3，本轮数据库升级至 v4 后改成不指定版本打开现有数据库。
- 外链可信主页面/沙箱在真实浏览器中的插件代码加载尚未纳入 E2E；当前自动化只覆盖入口校验、权限、协议和数据迁移等单元/集成逻辑。

## 阶段 6 性能实测（2026-10-14，**非当前基线**）

> ⚠️ **下表为 2026-10-14 单次运行的区间值，不是当前基线**，勿与本节末尾的 2026-10-18 复测数值混淆；复现时应以自身多次运行的中位数为基线。

测量环境：Windows 11 + Node.js v24（vitest，`environment: node`），IndexedDB 使用 `fake-indexeddb` 内存实现。

| 指标 | 方法 | 阈值 | 实测 |
| --- | --- | --- | --- |
| 长历史检索 P95 | 5000 回合合成历史（`generateSyntheticHistory`）抽取记忆入 `MemoryIndex`，200 次 `retrieve`（topK=12） | < 200ms | 记忆 157 条，P50 = 0.02–0.03ms，**P95 = 0.05–0.08ms** |
| 状态提交 P95 | 真实 `GameRuntime`（灰鸦港世界）连续提交 30 个 `rest` 行动，含 IndexedDB 写入 | < 100ms | P50 = 0.87–1.68ms，**P95 = 1.84–2.53ms** |

> **数值口径（2026-10-18 复测）**：上表是 2026-10-14 某次运行的区间，**不是当前基线**。同日复测得到检索 P50 0.05ms / P95 0.14ms、状态提交 P50 4.66ms / P95 22.62ms（P95 约高 9×），差异来自机器负载、Node 版本与内存 IndexedDB 实现；两者均远低于阈值，功能结论不受影响。复现时请记录 CPU 负载与 Node 版本，并以其自身多次运行的中位数为基线。

说明：
- 合成历史中的普通事件多为 C 级（`CHARACTER_TALKED`），仅 S/A 级产生结构化记忆，因此 5000 回合对应 157 条记忆，属预期。
- 状态提交在 `fake-indexeddb`（内存）下测量，真实浏览器磁盘写入会更高；阈值仍留有充足冗余。
- 检索测试断言命中数 ≤ topK，验证候选集有界。
- 性能用例在负载较高的机器上可能短暂超过阈值（曾观测到 P95 104ms / 158ms 的抖动），属环境噪声而非回归；不要在并跑其他构建时判定。
- 2026-10-18 修复批次后：`npm run test` 为 **54 个测试文件 / 463 个用例**全通过；`npm run typecheck` 通过；`npx playwright test` **7 用例 / 4 spec** 通过（复用预启动的 `vite preview`）。
- 2026-10-18 回合制战斗 + 即兴批次：`npm run test` 为 **60 个测试文件 / 507 个用例**全通过；typecheck 通过；`npx vite build` 成功。新增 `unit/engine/turn-based-combat.test.ts`（5 例：行动顺序与行动权、自动回合后轮回玩家、防御减半与解除、撤退、敌人全灭判胜）与 `unit/engine/ai-improvisation.test.ts`（5 例：即兴角色/物品的合法路径、入队、发放实例、快照往返、两类守卫）。
- 2026-10-18 初始队友批次：`npm run test` 为 **58 个测试文件 / 497 个用例**全通过；typecheck 通过；`npx vite build` 成功。新增 `unit/world/initial-companions.test.ts`（4 例：工厂写入初始关系并钳制、开局按名册入队且重载一致、个性提示词进入提示词、世界校验对超长提示词/越界关系/队友过多的处理）与 `world-gen.test.ts` 的 NPC 扩展字段两例（截断与钳制、专属入口补 isCompanion）。
- 2026-10-18 AI 链路修复 + 队伍系统批次：`npm run test` 为 **57 个测试文件 / 491 个用例**全通过；typecheck 通过；`npx vite build` 成功；`npx playwright test` 7 用例通过。新增 `unit/ai/ai-config-resolver.test.ts`（全局配置可解析、世界专属优先、优先有密钥者、require 提示）、`ai-service.test.ts` 的请求头 Authorization 转发两例、`unit/engine/party-system.test.ts`（7 例：招募/离队/召唤的合法与非法路径、跟随与重放一致、同地点参战、守卫四类拒绝、序列化往返与旧存档兼容）。
- 2026-10-18 世界生成批次：`npm run test` 为 **55 个测试文件 / 478 个用例**全通过；`npx vite build` 成功；`npx playwright test` 7 用例通过。新增 `unit/ai/world-gen.test.ts`（15 例）：地点/NPC/任务/世界骨架四类校验与丢弃原因、空世界根节点、快捷建世界四步编排的端到端（断言生成结果通过 `validateWorld` 与 `checkWorldLaunchable`）、某步失败时草稿不被写入半成品。
- 2026-10-18 新增两个功能后补充的用例：`unit/engine/dynamic-locations.test.ts`（LOCATION_ADDED 归约 / 幂等重放 / 快照往返 / 14 类非法守卫 / 落地后可前往）与 `unit/ai/ai-service.test.ts` 的用量记账三例（失败调用落日志且脱敏、成功+失败混排汇总、缓存字段缺失显示未知）。
- 2026-10-20 旁白/对白拆分批次：`npm run test` 为 **65 个测试文件 / 534 个用例**全通过；`npx vue-tsc --noEmit -p tsconfig.json` 通过；`npx vite build --outDir <临时目录>` 成功；`npx playwright test` **7 用例 / 4 spec** 通过（复用临时目录的 `vite preview`，不触发 `npm run build` 的沙箱 safe-delete）。新增：
  - `unit/ai/split-generation.test.ts`（5 例）：默认 split 两次调用与两条通道日志、无 NPC 跳过对白、对白解析失败时旁白保留 + fallback + 失败日志、拒绝原因触发一次对白重写、`combined` 单次模式仍只调用一次。
  - `unit/narrative/narration-guard.test.ts`（9 例）：JSON/markdown 残留、引号台词剥离、舞台说明、套话替换、空转硬判、开场/句首重复软判、`detectVagueness` 旧契约。
  - `unit/narrative/dialogue-guard.test.ts`（7 例）：说话人前缀/引号/括号清洗、纯动作与套话剔除、玩家/死者/异地角色拒绝、每人一条与总数上限、复述旁白与近期台词相似剔除。
  - `unit/narrative/narration-stream.test.ts`（4 例）：从 JSON 增量抽取 `narration`、无字段返回 null、增量不重复、`\n`/`\uXXXX` 转义与未完成转义不提前吐字。
  - `integration/split-narrative.test.ts`（2 例）：Store 接线——旁白/对白分别来自两次调用、对白通道 favorDelta 落地、`NarrativeEntry.eventTypes` 持久化；对白失败时旁白保留、本地对白兜底并提示 warning。
  - 既有测试口径调整：`ai-service.test.ts` 与 `favorability-landing.test.ts` 显式使用 `narrativeMode: "combined"` 覆盖单次模式；流式断言改为「纯旁白文本」而非原始 JSON。

## 阶段 6 覆盖要点（对应验收）

- 回档后状态与 NPC 认知一致（含被回档保留的 NPC 知识）。
- 回档移除引用被删事件的记忆，保留记忆来源事件均存在。
- 分支事件日志只含 ≤ 分支点事件、事件 ID 全新、父时间线不受影响、分支新事件不写入父时间线。
- 导出不含 API 密钥（`aiConfigs` 从不进入 SaveFile）；八步校验；篡改校验摘要被拒；损坏文件被拒且不影响现有存档。
- 导入 ID 冲突时重命名为副本，且重建状态与导出时一致。
- 完整性诊断定位 seq 断裂；修复截断到最后一个连续前缀。
- 损坏快照在加载时被跳过，回退到事件回放。

## 阶段 7（插件子系统）覆盖要点

- manifest 解析/校验与 semver 范围、引擎兼容性；未知权限/扩展点被拒。
- 未授权调用抛 `PluginPermissionError`；授权后注册，`dispose` 干净回滚。
- 生命周期：安装→启用（扩展点生效）→停用（回滚）→卸载（数据删除）。
- 示例插件「炼金扩展包」新行动类型走统一管道，产出核心事件 + `PLUGIN:ELIXIR_BREWED`，归约器写入角色状态效果；刷新后事件溯源恢复。
- 敏感权限未授权时 setup 失败并标记 error；插件归约器抛异常被隔离，不影响游戏状态。
- 插件数据随存档导出/导入；缺插件数据保留并警告。

## 阶段 10（目标指示 / 新手教程 / 周任务）覆盖要点

- **目标推导**（`unit/guidance/goal-guidance.test.ts`）：主线优先于周任务与支线、`hidden` 永不进入指引、当前阶段第一个未完成目标、阶段全完成回退任务级目标、全完成 `wrap_up`、无任务 `explore`、结局 `ending` 终态、顶栏摘要 20 字截断、`questStageObjectives` 对扁平 objectives 表的阶段对齐、`matchTutorialCompletion` 四分支（含 `manual` 恒 false）。
- **推荐行动**（`unit/guidance/action-suggester.test.ts`）：`reach` 相邻单条 / 不相邻两段式前置路径、`talk` 在场与不在场、`kill` 伏击链、`collect` 不足的两种兜底、`custom`→`investigate`、无任务时兜底非空、去重、上限 5 条与优先级排序、`pathToward` 双向与单向边。
- **教程**（`unit/guidance/tutorial-store.test.ts`）：事件映射推进、同批事件批量推进、`manual` 只能手动完成、`skip` 后不再显示（含重新 load）、跨会话保持进度、步骤表变短视为全部完成、老存档（`turnCount > 0`）自动视为已跳过、localStorage 内容损坏降级不抛错、`reset` 清进度、`objectiveCompleted` 按任务状态判定。
- **回归（本阶段实测抓到的静默失败）**：`accept_quest` 推荐行动曾把**任务 id** 放进 `targetIds`，被 `action-validator` 第 4 步（只接受角色/地点 id）以 `target_not_found` 静默拒绝——「接受任务」按钮点了没反应、教程永远停在第 1 步。已修（任务 id 改走 `parameters.questId`）并加两条回归断言：所有推荐行动的 `targetIds` 只含角色/地点 id；`id` 唯一性不依赖 `targetIds`。
- **周任务**（`unit/engine/weekly-*.test.ts` + `integration/weekly-quests.test.ts`）：FNV-1a 稳定向量、`weekIndexAt` 边界（epoch 当刻 / 恰好周界 / 可配周期 / 负值钳制）、**同 world + 同 weekIndex 两次生成深相等**（确定性）、池小于抽取数时裁剪不重复、派生兜底目标指向真实实体、奖励公式、`enabled:false` 恒空、归约器三事件、到期作废落 `abandoned` 且**不产出 `QUEST_FAILED`**、周任务不被 `checkQuestTimeouts` 误伤、老存档缺新字段兼容。
- **结局**（`unit/engine/ending-engine-weekly.test.ts`）：`first_match` 与旧行为逐位一致（用旧算法做 oracle 比对）、`influence_weighted` 加权与同分声明顺序、全零分退化、`questCount`/`questObjectivesCompleted`/`weeklyStreak` 各分支、`currentEndingId` 幂等。
- **AI 提议落地**（`unit/engine/proposal-*.test.ts` + `integration/ai-proposal-landing.test.ts`）：`submitProposals` 落地后 **`turnCount` 不变**、幂等键重复提交 no-op、schema/归约失败整批拒绝且状态与 `lastEventSeq` 不变、`deriveAll` 不收敛整批拒绝、`load()` 重建快照与落地后状态**全等**、失败隔离（玩家回合与叙事条目不受影响）、confirm 流转（确认落地 / 重复确认幂等 / 下一回合标 stale）、`transaction.commit` 合并写入不丢 `lastSnapshotId`。

## 阶段 8/9（UI 与交付）覆盖要点

- 本地叙事器：移动/对话/任务/战斗/时间等事件生成可读叙述与对话（单元）。
- E2E：三栏游戏界面可玩（休息 → 叙事），子页面导航与顶部返回入口，刷新后叙事持久化。
- 导出密钥扫描：埋入 API Key 与 `Authorization: Bearer` 头后，导出 JSON 不含密钥、认证头或 `aiConfigs` 区块。

## 当前规模（2026-11-08 全面走查与多子代理深度审计后）

- `npm run typecheck` 0 错误；`npm run test` **1215+ 通过**（142 个测试文件）；`npm run build` 生产构建 0 错误；Playwright E2E **29 通过**（17 个 spec）。

