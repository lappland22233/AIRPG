# 2026-11-08 全系统功能、架构与提示词深度走查主审计报告
## (Master System-Wide Deep Audit Report)

**审查执行组织**：Antigravity Multi-Subagent Concurrent Review Swarm (7 大专项审计代理)  
**审查基准时间**：2026-11-08  
**审查工程对象**：Worldloom Engine（织世引擎）v0.1.0 完整源码仓库与工程基线  
**测试基线规模**：142 个测试套件，1215 个单元/集成测试，17 个 Playwright E2E 规格（29 个端到端场景），100% 通过  

---

## 一、执行摘要与全景健康度矩阵

本次走查调度 7 个专属审查代理，对全系统 **250+ 个源码与文档文件、逾 45,000 行核心代码** 展开了穿透式并发审计。

### 7 大领域审计健康度总览

| 审计子域 | 负责代理 | 代码与文件规模 | 核心评定 | 发现缺陷 (P0 / P1 / P2 / P3) | 状态 |
| :--- | :--- | :--- | :---: | :---: | :---: |
| **Domain 1: AI 核心与全量提示词** | Agent 1 (`75343122`) | 41 文件 / 8,200+ 行 | **高危隐患** | 2 / 5 / 3 / 2 | 待修复 |
| **Domain 2: 游戏引擎核心与规则** | Agent 2 (`61a64567`) | 39 文件 / 8,522 行 | **逻辑死锁** | 2 / 3 / 3 / 1 | 待修复 |
| **Domain 3: 叙事引擎与记忆系统** | Agent 3 (`907975d5`) | 26 文件 / 4,173 行 | **时序穿透** | 2 / 4 / 4 / 2 | 待修复 |
| **Domain 4: IndexedDB 持久层与存档** | Agent 4 (`95ed7207`) | 38 文件 / 4,198 行 | **数据一致性** | 2 / 4 / 4 / 2 | 待修复 |
| **Domain 5: 前端状态、视图与无障碍** | Agent 5 (`4bca82e2`) | 65 文件 / 13,634 行 | **体验缺陷** | 0 / 5 / 4 / 2 | 待修复 |
| **Domain 6: 插件、世界与 Electron 壳** | Agent 6 (`032e2c79`) | 41 文件 / 6,564 行 | **安全漏洞** | 2 / 4 / 3 / 1 | 待修复 |
| **Domain 7: 项目文档与测试矩阵** | Agent 7 (`2a354ec3`) | 15 文档 / 159 测试文件 | **台账滞后** | 0 / 3 / 2 / 0 | 待校准 |
| **全系统总计** | **7 大专项子代理** | **265 文件 / 45,291 行** | **需整改加固** | **10 / 28 / 23 / 10** | **启动治理** |

---

## 二、全系统顶级致命缺陷（P0 级 10 项）综合索引

```mermaid
flowchart TD
    subgraph P0_Blockers [P0 级严重缺陷分布]
        P0_1["AI-01: Token 预算异常泄漏导致后续回合雪崩报错"]
        P0_2["AI-02: 截断 Markdown 代码围栏导致 JSON 修复死锁"]
        P0_3["ENG-01: 战斗失衡 Stagger 导致玩家回合永久软锁死局"]
        P0_4["ENG-02: 承诺系统凭空印发物资且交付物品不扣减"]
        P0_5["MEM-01: 向量混合检索未校验 currentSeq 引发未来记忆穿透"]
        P0_6["MEM-02: 故事记忆缺失 target 标签时无条件覆写清空情景记忆"]
        P0_7["SAVE-01: createBranch 跨 8 个独立事务中途失败无回滚破坏存档"]
        P0_8["SAVE-02: importSaveFile 失败回滚遗漏 persistState 实体缓存"]
        P0_9["SEC-01: IPv4 映射 IPv6 十六进制规范化绕过主进程 SSRF 过滤"]
        P0_10["SEC-02: net.fetch 默认自动跟随 HTTP 重定向击穿私网防御"]
    end
```

1. **[P0-AI-01] Agent 运行时与 Embedding 预算预扣泄漏**（`agent-runtime.ts:236`, `embedding-service.ts:89`）：重试耗尽抛错或单端 token 结算时未执行 `refund()`，未核销的 Token 累积使后续轮次持续触发 `agent_budget` 报错。
2. **[P0-AI-02] 截断代码围栏破坏 JSON 提取**（`output-schema.ts:189-201`）：模型输出被 token 上限截断时，开头包含 ```` ```json ```` 但结尾缺少 ```` ``` ````，导致修复器修补后仍为非法 JSON，误判为 `invalid_json` 并跳过 Token 扩容重试。
3. **[P0-ENG-01] 战斗失衡（Stagger）状态机导致玩家行动死锁**（`combat-turn.ts:161-192`）：角色失衡时将其 AP 置 0 后 `advance()` 仍返回 `true`。轮到玩家时以 0 AP 挂起，且任何操作均因 AP <= 0 被拒，战斗陷入永久死锁；轮到 AI 时，AI 仍强行攻击，失衡惩罚失效。
4. **[P0-ENG-02] 承诺系统违背物质守恒与收集品交差不扣除**（`promise-engine.ts:74`, `negotiated-trade.ts:53`）：未校验/冻结 NPC 资金，承诺达成时凭空给玩家发金币与物品；且收集类任务达成后未从玩家背包扣除物品。
5. **[P0-MEM-01] 混合向量检索漏校验 `currentSeq` 导致未来记忆穿越**（`memory-service.ts:281`）：向量检索未过滤 `memory.sourceSeq <= query.currentSeq`，分支或回档时未来时间线的记忆被高分召回，引发剧透与时序错乱。
6. **[P0-MEM-02] 故事记忆缺失 `target:` 标签时无条件误覆盖**（`memory-service.ts:63-67`）：未带物品/地点 ID 的故事事件在 `sameFact` 判定中全部返回 `true`，导致常规战斗与情感情景记忆被新事件完全覆写。
7. **[P0-SAVE-01] `createBranch` 分裂为 8 个独立事务且无失败补偿**（`timeline-manager.ts:243-362`）：中途遇到配额不足或崩溃时，生成没有状态头与实体的残缺时间线，再次加载必然崩溃。
8. **[P0-SAVE-02] `importSaveFile` 失败回滚遗漏 `persistState` 实体缓存**（`save-service.ts:414-451`）：导入失败回滚未清理角色、地点、物品与任务文档，造成永久孤儿数据泄漏。
9. **[P0-SEC-01] IPv4 映射 IPv6 十六进制规范化绕过主进程 SSRF 过滤**（`electron/main.ts:99-112`）：WHATWG URL 将 `[::ffff:127.0.0.1]` 规范化为 `[::ffff:7f00:1]`，十六进制点分被现有正则放行，穿透至内网。
10. **[P0-SEC-02] 主进程 `net.fetch` 自动跟随 HTTP 重定向**（`electron/main.ts:132, 160`）：默认 `redirect: "follow"` 使得外网恶意 302 跳转可直接攻击本机 127.0.0.1 或云元数据服务。

---

## 三、各领域核心审计发现与加固建议

### Domain 1: AI 核心与全量提示词
- **[P1-AI-03] 主体自主权违规被硬编码排除出反馈**（`quality-feedback.ts:25`）：`buildNarrationFeedback` 仅收集 `soft` 级别问题，`agency_violation`（hard 级）无法注入改写指示，反而直接触发 `facts_only` 降级将旁白清空为 `""`。
- **[P1-AI-04] 套话清洗提前破坏自主权判定**（`ai-service.ts:349`）：`cleanNarration` 剥除“心中涌起”导致 `detectAgencyViolation` 正则失配，越权语句被破坏后穿透守卫。
- **[P1-AI-05] 缺乏推理模型 `<think>` 标签清洗**（`output-schema.ts`, `agent-runtime.ts`）：DeepSeek/Qwen 的思维链污染 JSON 提取并塞爆上下文历史。
- **[P1-AI-06] 稳定前缀未过滤 `loc-rt-*`**（`prompts/shared.ts:112`）：动态地点实例前缀泄漏至稳定前缀，破坏 KV-Cache 稳定性。

### Domain 2: 游戏引擎核心与规则
- **[P1-ENG-03] POI 交互直接脏写只读结构共享的世界定义**（`reducers/world-reducer.ts:243`）：`poi.isDepleted = true` 污染全局静态模板对象，应转由 `locationRuntime` 维护。
- **[P1-ENG-04] 归约器内部调用非确定性 `uuid()`**（`reducers/inventory-reducer.ts:48`, `reducers/quest-reducer.ts:131`）：打造与探索掉落装备时在 Reducer 中生成随机 ID，破坏事件重放确定性。
- **[P1-ENG-05] 动态任务覆盖已有进度与缺乏报酬上限**（`reducers/quest-reducer.ts:193`, `proposal-verifier.ts:417`）：`QUEST_ADDED` 未做幂等防护，且 AI 提议未限制金币/经验上限。

### Domain 3: 叙事引擎与记忆系统
- **[P1-MEM-03] Local Narrator 遗漏 25+ 种日常核心事件模板**（`local-narrator.ts:86-210`）：消耗品、换装、打造、修理、任务阶段、同伴招募等均落入 default 分支，离线降级频繁输出 `"一切如常。"`。
- **[P1-MEM-04] 逆向反向复述检测缺失与样本契约断裂**（`narration-guard.ts`, `game-narrative.ts`）：缺乏对旁白复读台词/玩家意图的检测，且传入裸文本使行为重复检测失效。
- **[P1-MEM-05] 混合检索得分公式对纯语义项严重不对称压制**（`memory-service.ts:287`）：未命中关键词但命中向量的记忆被硬编码置零多项维度且最高分被钉在 0.4。

### Domain 4: 数据持久层与存档
- **[P1-SAVE-03] `runInTransaction` 穿透未映射 `classifyError`**（`db/indexed-db.ts:211`）：`DOMException instanceof Error === true` 导致原生存储异常裸抛，上层 `DbError` 捕获失效。
- **[P1-SAVE-04] 快照重签算法标签错位**（`save-service.ts:594`, `timeline-manager.ts:326`）：SHA-256 快照被打上 `fnv64` 标签导致后续校验判为无法验证。
- **[P1-SAVE-05] 多时间线导入非活跃时间线时钟置零**（`save-service.ts:693`）：状态头 `worldTime` 丢失了真实推进的世界时间。
- **[P1-SAVE-06] `purgeWorldCascade` 截断 10,000 条日志**（`cascade-delete-service.ts:174`）：日志超额时静默泄漏。

### Domain 5: 前端状态、视图与无障碍
- **[P1-UI-01] `NarrativeStream.vue` 触顶自动分页加载监听失效**（`NarrativeStream.vue:70-93`）：`sentinelRef` 初始挂载为 null 且未设 watch，导致长局无法自动加载更早历史。
- **[P1-UI-02] `GameView.vue` 卸载未中止流式任务**（`GameView.vue`）：切页后后台继续请求模型消耗 Token。
- **[P1-UI-03] `WorldGenerationView.vue` 缺失离开守卫**（`WorldGenerationView.vue`）：误触导航导致耗时生成的世界草稿无二次确认直接丢弃。
- **[P1-UI-04] 全局 5 处弹窗未接入焦点陷阱且 useFocusTrap 在 fixed 容器下失效**（`HomeView`, `AiSettingsView`, `SaveView`, `useFocusTrap.ts`）：`offsetParent` 判定导致在 fixed 容器中误判元素不可见而锁死。

### Domain 6: 插件、世界与 Electron 壳
- **[P1-SEC-03] 生产环境 `will-navigate` 未限定 `dist` 目录**（`electron/main.ts:278`）：`url.startsWith("file://")` 允许外部本地恶意 HTML 加载并继承 preload 特权。
- **[P1-SEC-04] 任务前置条件缺乏环路 DAG 检测**（`world-validator.ts:203`）：A 依赖 B、B 依赖 A 产生任务永久不可完成死锁。
- **[P1-SEC-05] 世界地点图缺乏连通性 BFS 校验**（`world-validator.ts:193`）：未校验出生点是否可到达所有地点，孤岛地点导致任务卡死。
- **[P1-SEC-06] 缺失物品、配方与任务奖励的外键校验**（`world-validator.ts:123-220`）：未检查 currencyId、材料与产物是否在当前世界定义。

### Domain 7: 项目文档与测试矩阵
- **[P1-DOC-01] 文档严重滞后于代码实现（幽灵限制）**（`known-limitations.md`, `backlog.md`）：被动特技、属性自由配点、NPC 确定性日程、打造配方、元素连锁等已在代码与单测中完备落地，文档仍列为限制或候选计划。
- **[P1-DOC-02] 测试台账数字冻结**（`backlog.md`, `testing.md`）：记载 130 套件/1168 用例（实为 142 套件/1215 用例），E2E 漏记 8 个 spec 文件。
- **[P1-DOC-03] 玩法更新计划处于 Proposal 状态未转正**（`gameplay-update-plan.md`）：12 个 Milestone 已 100% 落地合入主干，文档需转正为 Release。

---

## 四、加固实施与验证计划

主协调代理将立即分批次对上述 10 项 P0 阻塞与核心 P1 缺陷展开全量代码修复：
1. **第一批次（AI 与提示词）**：修复 Token 预算泄漏、思维链剥离与 JSON 截断修复、自主权反馈打通、前缀 `loc-rt-` 过滤。
2. **第二批次（游戏引擎核心）**：修复战斗 Stagger 软死锁、承诺系统物质守恒与收集扣除、POI 脏写消除、Reducer 确定性 ID 改造。
3. **第三批次（叙事与持久层）**：修复向量检索未来记忆穿越、故事记忆覆写、Local Narrator 模板补全、分支与导入原子回滚加固。
4. **第四批次（前端与容器安全）**：修复 Electron SSRF 十六进制与重定向逃逸、生产导航收紧、前端焦点陷阱与路由守卫补全。
5. **第五批次（文档与台账同步）**：校准 `known-limitations.md`、`backlog.md`、`testing.md` 与 `gameplay-update-plan.md`。
6. **最终验证**：执行全量 `npm run typecheck` 与 `npm test`，确保 1215+ 个自动化用例 100% 通过无回归。
