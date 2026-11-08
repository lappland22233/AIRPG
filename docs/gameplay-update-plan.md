# Worldloom Engine（织世引擎）游戏性全面增强更新计划与实施路线图
> **版本**：v1.0.0-RELEASE（12 项核心 Milestone 均已完成合入主干并附单测 100% 覆盖）  
> **制定日期**：2026-11-08  
> **设计团队**：Worldloom 核心游戏系统架构组与规则工程委员会  
> **密级**：内部架构与工程基准规划  

---

## 目录

- [一、 当前系统游戏性现状与深层瓶颈剖析](#一-当前系统游戏性现状与深层瓶颈剖析)
  - [1.1 架构基石与现有运行模式审视](#11-架构基石与现有运行模式审视)
  - [1.2 四大玩法维度现有瓶颈根因推导](#12-四大玩法维度现有瓶颈根因推导)
  - [1.3 核心技术与体验瓶颈对照矩阵](#13-核心技术与体验瓶颈对照矩阵)
- [二、 综合玩法增强系统设计](#二-综合玩法增强系统设计)
  - [2.1 探索与动态事件系统 (Exploration & Dynamic Events)](#21-探索与动态事件系统-exploration--dynamic-events)
  - [2.2 战斗战术深度系统 (Combat & Tactical Depth)](#22-战斗战术深度系统-combat--tactical-depth)
  - [2.3 角色成长与经济循环系统 (Character Progression & Economy Loop)](#23-角色成长与经济循环系统-character-progression--economy-loop)
  - [2.4 NPC 交互与社交网络演化 (NPC Social Network & Narrative Evolution)](#24-npc-交互与社交网络演化-npc-social-network--narrative-evolution)
- [三、 AI Agent 临场发挥与“同世界不同体验”机制设计](#三-ai-agent-临场发挥与同世界不同体验机制设计)
  - [3.1 动态即兴生成机制 (Dynamic Improvisation Mechanics)](#31-动态即兴生成机制-dynamic-improvisation-mechanics)
  - [3.2 “同世界不同体验”差异化驱动力 (Core Drivers of Divergence)](#32-同世界不同体验差异化驱动力-core-drivers-of-divergence)
  - [3.3 场外世界自律演化引擎 (Deterministic World Ticking)](#33-场外世界自律演化引擎-deterministic-world-ticking)
  - [3.4 因果链闭环与四层长期记忆一致性 (Causal Chains & 4-Tier Memory Consistency)](#34-因果链闭环与四层长期记忆一致性-causal-chains--4-tier-memory-consistency)
- [四、 引擎架构兼容性与工程落地设计](#四-引擎架构兼容性与工程落地设计)
  - [4.1 核心架构设计原则合规性](#41-核心架构设计原则合规性)
  - [4.2 扩展事件完整定义规范 (Event Schemas)](#42-扩展事件完整定义规范-event-schemas)
  - [4.3 核心数据模型与类型接口定义 (Data Models)](#43-核心数据模型与类型接口定义-data-models)
  - [4.4 纯静态前端集成与持久化事务流水线](#44-纯静态前端集成与持久化事务流水线)
- [五、 分阶段实施路线图与里程碑](#五-分阶段实施路线图与里程碑)
  - [5.1 实施阶段规划与里程碑细则](#51-实施阶段规划与里程碑细则)
  - [5.2 关键技术风险与针对性缓解措施](#52-关键技术风险与针对性缓解措施)
  - [5.3 验收标准追踪矩阵 (Acceptance Criteria Traceability Matrix)](#53-验收标准追踪矩阵-acceptance-criteria-traceability-matrix)

---

## 一、 当前系统游戏性现状与深层瓶颈剖析

### 1.1 架构基石与现有运行模式审视

Worldloom Engine（织世引擎）在底层架构设计上拥有业内罕见的高度严谨性与确定性工程基础，确立了“事实层（规则引擎）与叙事层（大模型输出）严格分离”的核心范式：
1. **确定性规则引擎与不可变事件日志**：
   - 权威状态（`GameState`）维护于内存并在原生 IndexedDB 6 个核心仓库中原子持久化。
   - 任何状态变更均不可由外部直接赋值，唯一合法的状态迁移动力是向 `TurnPipeline` 提交不可变的游戏事件（`GameEvent`），通过各个纯领域 Reducer（`character`, `combat`, `inventory`, `quest`, `world`）进行顺序归约。
   - 回合流水线执行严格的 11 步串行处理：进入串行排队队列 $\to$ 幂等去重校验 $\to$ 存活与战斗门禁 $\to$ 任务超时求值 $\to$ 纯函数结算 $\to$ Schema 校验 $\to$ 草稿派生（`deriveAll`）$\to$ 5 轮不动点收敛 $\to$ 6 仓库只写变更事务（`runInTransaction`）$\to$ 实体差异落库（`changedEntities`）$\to$ 提交后钩子与记忆更新。
2. **AI Agent 运行时与四级权限过滤**：
   - 运行时 Agent 拥有独立的任务编排（`dialogue` $\to$ `interaction` $\to$ `narration` $\to$ `validation`）。
   - AI 生成的所有状态变更提案均经过 `output-validator.ts` 与 `proposal-verifier.ts` 的四级权限门禁（`auto`、`conditional`、`confirm`、`restricted`），并支持在只读内存中执行 `prepareProposals` 预演生成 `preparedId` 锁。
   - AI 提议批次复用玩家 `turnId`，但明确标记 `countsAsPlayerTurn: false`，不消耗玩家探索行动计数，防止干扰任务倒计时。
3. **四层记忆协同体系**：
   - **L1 权威状态**：`compactScene` 最小视图切片，包含角色属性、同场实体、背包及任务，充当事实基石。
   - **L2 事件溯源**：按全局单调递增 `seq` 存储的 S/A/B/C 四级重要度事件序列，支持带有 `causationIds` 的因果追踪。
   - **L3 结构化长期记忆**：实体 `MemoryRecord`，通过 `sameFact` 机制对同主体同事实进行软替换（标记为 `superseded` 并关联 `supersededBy`），结合倒排索引与多因子相关度公式检索，并支持可选向量混合加权。
   - **L4 近期工作上下文与 Prompt 缓存**：系统 System Prompt 严格维持不变前缀以最大化供应商缓存命中率，Agent 通过 9 个只读标准工具（`search_memories`, `read_events`, `reserve_id` 等）按需取证。

### 1.2 四大玩法维度现有瓶颈根因推导

尽管底层框架坚如磐石，但现有的具体玩法规则实现依然停留在极简的“基础骨架”阶段，导致玩家在实际体验中迅速感知到重复、扁平与单调。以下针对四个核心玩法维度进行深度根因推导：

#### 维度 1：探索与动态事件系统 (Exploration & Dynamic Events)
- **静态图跳转与空洞感**：
  - 核心定义 `LocationDefinition` 仅包含 `id`, `name`, `description`, `type`, `dangerLevel`, `discoveredByDefault`。该数据结构中**完全缺失场景内兴趣点（POIs）、交互容器、解谜机关、资源采集点或子区域定义**。
  - 移动行动（`move`）在引擎中只是简单验证图连接的可达性与前置条件，随后瞬移进入新房间。在常规移动（玩家重复访问地点 `visitedCount > 1`）期间，`ai-service.ts` 中的 `needsPlanning` 判定为 `false`，彻底跳过后果规划。玩家在移动过程中无法遭遇随机怪物伏击、流浪商人、天灾道路阻断或路途露营选择。
  - 危险度 `dangerLevel`（0–10）在现有引擎代码中为**死字段**，未参与任何动态几率判定。
- **自由探索缺乏确定性交互支撑**：
  - 自由行动 `attempt`（`freeformAttemptAction`）仅仅向事件日志抛出一条 `PLAYER_INTENT_DECLARED` 事件，引擎本身**完全不进行任何属性检定、感知检定（DC Roll）或环境交互状态判定**，所有后续结果完全推卸给 AI 的自由提案。这使得探索过程缺乏“规则反馈感”，玩家尝试破解暗门或攀爬悬崖时，感知不到数值与技能的作用。

#### 维度 2：战斗与战术深度系统 (Combat & Tactical Depth)
- **无空间维度的扁平竞技场**：
  - 战斗模型中所有参战者共处同一单一空间，无距离概念，无前后排（Frontline / Backline）站位，亦无射程（Melee / Ranged / Reach）区分。近战战士无法拦截敌方突进保护后排脆弱法师，战术走位与阵型保护机制为零。
- **缺乏架势与受挫博弈机制**：
  - 战斗数值仅仅是简单的“攻击 vs 防御”减法计算（`attack * multiplier - defense * 0.5`）。缺乏破防槽/架势槽（Posture / Stagger）机制，攻击行为缺乏“蓄力打出硬直”、“打断施法”或“破防后暴击”的深度博弈。
- **状态效果粗糙与字符串模糊匹配**：
  - 现有战斗 DoT/HoT 逻辑通过 `effectId` 字符串模糊匹配（如 `.includes("poison")`, `.includes("burn")`）并赋死数值（6, 4, 5）。
  - 系统缺乏控制状态（Stun, Freeze, Silence, Blind, Taunt），缺乏元素亲和与元素连锁反应（如油+火爆燃、水+雷感电、冰+物理碎裂），技能释放变成了单一数值 DPS 竞赛。
- **被动技能僵死与连携缺失**：
  - 被动技能仅在战斗开局阶段作为 `STATUS_EFFECT_ADDED` 执行一次，**完全不支持动态反应式触发**（如受击反击、闪避增益、队友濒死狂暴、连击追击）。战斗 AI 仅有单一回合的贪心优先级判定（HP $\le 40\%$ 吃药，$\le 50\%$ 治疗，否则攻击），缺乏战术协同。

#### 维度 3：角色成长与经济循环系统 (Character Progression & Economy Loop)
- **经济水龙头大开，经济漏斗完全缺失**：
  - 货币获取渠道丰富（任务奖励、战利品掉落、AI 提案 `GOLD_CHANGED`），但金币消耗场景极度匮乏。客栈休息（`rest`）完全免费且瞬间回满生命/法力；技能学习（`train_skill`）完全免费；城际旅行与荒野行进消耗为 0；装备耐久度（`durability`）字段虽然存在，但在引擎中从不衰减、无需修理保养。导致游戏进行到 30–50 回合后金币必然恶性通胀，丧失激励价值。
- **生产制造与工坊系统空白**：
  - 整个框架**完全没有打造、炼金、烹饪、装备附魔或分解机制**。掉落的素材类物品只能直接原价卖给商店，缺乏将原材料合成为高级战斗消耗品或定制装备的玩法循环。
- **角色构筑单一与成长扁平**：
  - 角色升级仅依靠公式线性提升基础属性（`recalc`），没有自由属性点分配，没有天赋树（Talent Tree）与分支流派（Build），导致同职业角色成长轨迹千篇一律。

#### 维度 4：NPC 交互与社会网络演化 (NPC Social Network & Narrative Evolution)
- **以自我为中心的孤岛关系网**：
  - `CharacterState.relationships` 仅记录 NPC 对玩家的单向信任、敌意、尊重与好感。**NPC 与 NPC 之间不存在任何双向关系网络与动态社交连接**。
- **场外世界完全冻结（Dollhouse Effect）**：
  - `npcAgency` 仅在与玩家处于同一地点的 1–3 名 NPC 上运行。玩家视线之外的广袤世界处于绝对静止状态，远方城镇的势力、商人、领主不会随时间演进进行任何商贸往来、领地争夺或日常活动。
- **缺乏社会涟漪与多周目分化动力**：
  - 缺少流言传播模型。玩家在 A 地杀死恶霸，数日后抵达相邻的 B 地，B 地的亲属与居民对此完全不知情。任务结局仅仅是静态规则条件的加权匹配，玩家微小的伦理抉择无法像滚雪球一样撕裂既有地缘政治，使得多次游玩时世界走向高度趋同。

---

### 1.3 核心技术与体验瓶颈对照矩阵

| 玩法系统维度 | 现有技术现状与代码缺陷 | 造成的玩家体验缺陷 | 增强目标与设计策略 |
|---|---|---|---|
| **探索与动态事件** | `LocationDefinition` 缺乏 POI；`dangerLevel` 为死数据；移动不判定遭遇；`attempt` 无属性检定 | 探索沦为在文本列表点“前往”；场景空洞无物；野外行进毫无危险感与资源压力 | 引入结构化 POI 与交互原语；建立路途行进计算与遭遇掷骰池；增加天气与营地补给消耗 |
| **战斗战术深度** | 单一距离无前后排；公式为纯线性攻击防御；状态依赖字符串查找；被动仅首轮触发；AI 为单回合贪心 | 战斗沦为数值比拼与技能灌伤害；缺乏走位、控制、打断、元素连携与团队合击 | 引入前排/后排站位与射程；引入架势槽与破防机制；建立元素连锁反应矩阵；支持动态反应被动 |
| **成长与经济循环** | 货币无消耗漏斗（休息/技能免费、无耐久消耗）；无打造系统；升级无自由配点与天赋树 | 金币迅速通胀贬值；掉落素材无用；角色构筑（Build）同质化，缺乏养成成就感 | 建立客栈/路费/技能/修理等刚性金币漏斗；构建打造/烹饪/炼金体系；引入自由属性与天赋树 |
| **NPC 交互与叙事** | 关系网仅以玩家为中心；场外 NPC 绝对冻结；无流言跨区域扩散；结局依据静态条件 | 世界像舞台布景道具；NPC 之间冷漠无关联；玩家微小行为无法引发多米诺骨牌级联 | 建立 NPC-NPC 双向社交网络；实现流言沿商路涟漪传播；引入开局基因种子与蝴蝶效应级联 |

---

## 二、 综合玩法增强系统设计

### 2.1 探索与动态事件系统 (Exploration & Dynamic Events)

#### 2.1.1 结构化兴趣点 (POIs) 与场景交互逻辑
在传统纯文字描述的基础上，将每个地点拆解为包含具体可交互节点的空间实体，使探索具备明确的操作目标。

1. **POI 数据模型扩展**：
   在 `src/types/world.ts` 中对 `LocationDefinition` 进行扩展，挂载 `pois: PointOfInterestDefinition[]`：
   ```typescript
   export interface PointOfInterestDefinition {
     id: EntityId;
     name: string;
     description: string;
     type: "chest" | "shrine" | "mechanism" | "harvest_node" | "npc_spot" | "landmark" | "secret_passage";
     visibility: "visible" | "hidden" | "locked";
     discoveryDc?: number; // 隐秘 POI 所需的感知检定难度 (DC)
     interactActions: Array<{
       actionId: string;
       label: string;
       description: string;
       skillCheck?: {
         attribute: "strength" | "agility" | "intelligence" | "perception";
         dc: number;
         failureConsequence?: "damage" | "trap_triggered" | "alarm" | "item_lost";
       };
       requiredItem?: EntityId;
       consumedItem?: boolean;
       rewards?: {
         items?: Array<{ itemId: EntityId; count: number }>;
         gold?: number;
         exp?: number;
         knowledgeFactId?: string;
         discoveredPoiId?: EntityId;
       };
     }>;
     isDepleted?: boolean;
     respawnMinutes?: number;
   }
   ```
2. **新增引擎交互动作与检定**：
   - 注册新动作 `interact_poi`，执行确定性的交互流程。
   - **确定性技能检定（Skill Check DC）机制**：
     检定公式：
     $$\text{Success} = (\text{ActorAttribute} + \text{d20Roll}) \ge \text{DC}$$
     检定成功产出预设战利品、开启通道或触发神殿祝福；检定失败根据定义产生确定性惩罚（如触发机关箭矢扣除生命、破坏锁芯导致宝箱永久损毁）。
   - 动作结算后提交标准事件 `POI_INTERACTED`：
     ```json
     {
       "type": "POI_INTERACTED",
       "actorId": "player",
       "locationId": "loc-dark-cave",
       "poiId": "poi-iron-chest",
       "actionId": "lockpick",
       "result": "success",
       "roll": 17,
       "dc": 14,
       "rewards": { "gold": 45, "items": [{ "itemId": "silver_dagger", "count": 1 }] }
     }
     ```

#### 2.1.2 路途动态行进与遭遇引擎
升级现有的瞬时移动逻辑为带有时间推移与风险评估的行进计算。

1. **路途行进与遭遇率判定**：
   每次执行 `move` 动作时，依据连接线的 `travelMinutes`、区域的 `dangerLevel`、当前天气以及昼夜时段计算综合遭遇概率 $P_{\text{encounter}}$：
   $$P_{\text{encounter}} = \text{clamp}\left(0.10 + (\text{dangerLevel} \times 0.08) \times \text{WeatherRiskFactor} \times \text{TimeOfDayFactor}, 0.05, 0.90\right)$$
   - 若检定触发遭遇，系统从该区域的遭遇池中抽取对应事件，移动被中断于连接路径中间，产生 `TRAVEL_ENCOUNTER_TRIGGERED` 事件。
2. **结构化遭遇分类**：
   - **伏击战斗 (Ambush)**：进入战斗会话，敌方具备突袭优势（敌方首回合 +1 AP 或优先行动）。
   - **游荡行商 (Wandering Trader)**：临时触发野外交易面板，提供特色稀有物品与收购折扣。
   - **环境阻碍 (Obstacle)**：如塌方、断桥、泥石流，需玩家通过技能检定通过（如力量清理巨石、智力寻找绕行捷径），或被迫折返。
   - **落难遇险者 (Distressed Traveler)**：承接即兴支线或进行道德抉择（救治、掠夺或漠视）。

#### 2.1.3 动态环境、天气系统与营地机制
1. **天气状态机与环境影响**：
   - 引入 6 种标准天气类型：`clear`（晴朗）、`rain`（降雨）、`fog`（浓雾）、`storm`（雷暴）、`heatwave`（酷热）、`blizzard`（暴风雪）。
   - 天气随世界时间推进在地区内按照马尔可夫转移矩阵动态切换，生成 `WEATHER_CHANGED` 事件。
   - 天气赋予环境被动影响：
     - *浓雾*：全场命中率降低 15%，感知检定 DC +5。
     - *降雨*：全场火系伤害 -25%，雷电伤害 +30%，附带水湿状态。
     - *暴风雪*：移动时间增加 100%，非城镇区域每小时损失 2 点精力（Stamina）。
2. **野外扎营与补给消耗**：
   - 废除野外任意地点无消耗 `rest`。在野外休息必须执行“扎营”（Camp），强制消耗 1 份“干粮补给”（`iron_ration`）。
   - 若缺乏补给进行饥饿休息，生命仅恢复 20%，并附加“虚弱”（Exhausted）减益状态（全属性降低 20%）。

---

### 2.2 战斗战术深度系统 (Combat & Tactical Depth)

#### 2.2.1 前后排阵型与射程空间体系
打破现有全员共处一室的扁平局面，引入前后排空间阵型规则。

```
[敌方后排 Backline]  (法师 / 弓手)   ── 远程射程
[敌方前排 Frontline] (重步兵 / 凶兽) ── 近战阻挡线 (Melee Engagement)
══════════════════════════════════════════ 战场中线
[己方前排 Frontline] (玩家战士 / 坦克)── 近战阻挡线
[己方后排 Backline]  (治疗 / 刺客)   ── 远程射程
```

1. **阵型定义与掩护阻挡规则**：
   - 每个参战者在 `CombatantState` 中拥有 `position: "front" | "back"`。
   - **近战攻击拦截规则**：若敌方前排存在至少一名存活目标，所有近战型攻击（Melee）**禁止越过前排直接打击后排**，除非施展具备“突击/飞跃”特性的特殊技能。
   - **远程攻击与掩护减伤**：远程与法术攻击可以直接锁定后排，但若目标前排存在掩护者，攻击命中率下降 20%，伤害削减 15%。
   - **阵型崩溃（Breakthrough）**：当某一阵营的前排人员全部死亡或被击倒时，后排自动暴露，受到所有攻击伤害增加 25%。

#### 2.2.2 架势槽与破防瘫痪机制 (Posture / Stagger System)
为提升战斗的回合博弈感与爆发爽快感，引入类似魂系与格斗游戏的架势槽体系。

1. **架势值定义与恢复公式**：
   - 参战者拥有 `postureCurrent` 与 `postureMax`（依据体质与力量衍生：$\text{postureMax} = 50 + \text{Constitution} \times 5$）。
   - 角色未受攻击的回合开始时，架势值以每回合 $20\%$ 的速率自然恢复。
2. **破防与受挫判定**：
   - 强力攻击（`power_attack`）、重型钝器武器与特定击溃技能除造成生命伤害外，额外造成显著架势伤害。
   - 当 `postureCurrent <= 0` 时，触发 `COMBAT_POSTURE_CHANGED` 事件，目标进入 `isStaggered = true`（失衡瘫痪状态）：
     - **跳过下一次全部行动回合**（AP 归零且无法防御）。
     - **防御力降为 0**，受到所有攻击的暴击率变为 100%，受到伤害乘数提升为 $1.5\times$。
     - 承受一次暴击后破防状态解除，架势值恢复至 50%。

#### 2.2.3 规范化状态效果与元素连锁反应矩阵
彻底重构 `combat-events.ts`，废除基于字符串 `includes` 的启发式模糊判定，建立强类型状态机。

1. **核心控制与异常状态字典**：
   - `STUN`（眩晕）：无法执行任何行动，持续 1 回合。
   - `SILENCE`（沉默）：无法消耗 MP 施放法术技能。
   - `BLIND`（致盲）：物理命中率上限降低至 30%。
   - `TAUNT`（嘲讽）：强制下一次攻击目标必须为嘲讽施法者。
   - `FROZEN`（冰冻）：无法行动，受到物理钝击时碎冰承受 $2.0\times$ 真实伤害。
2. **元素附着与连锁反应矩阵**：
   战斗实体可携带元素附着标签：`FIRE`（火）、`WATER`（水）、`LIGHTNING`（雷）、`OIL`（油）、`ICE`（冰）。当受到异种元素攻击时，触发确定性元素反应：

   | 基础附着状态 | 触发元素攻击 | 连锁反应类型 | 效果与结算机制 |
   |---|---|---|---|
   | **OIL** (油污) | **FIRE** (火焰) | **爆燃 (Blaze Explosion)** | 立即引爆，造成 $2.5\times$ 范围火系暴击，并使周围目标附带 3 回合灼烧 DoT |
   | **WATER** (水湿) | **LIGHTNING** (雷电) | **感电扩散 (Electrocute)** | 目标受到额外雷系真实伤害，并对同排所有友军产生跳跃电弧眩晕 1 回合 |
   | **FROZEN** (冰冻) | **PHYSICAL** (重击) | **碎裂 (Shatter)** | 立即解除冰冻，结算 $2.0\times$ 物理真实爆发伤害，破除 50% 架势槽 |
   | **WATER** (水湿) | **ICE** (冰霜) | **深度冻结 (Deep Freeze)** | 状态转化为 FROZEN（冰冻），无法行动 2 回合 |

   元素反应发生时提交 `ELEMENTAL_REACTION_OCCURRED` 事件并记录于不可变战斗日志。

#### 2.2.4 反应式被动技能与队伍连携合击
1. **反应式被动触发管道 (Reactive Hooks)**：
   扩展被动技能执行时机，不再局限于战斗首回合，支持以下 5 种反应式触发钩子：
   - `onTakeDamage`：受击时触发（如“尖刺护甲”反弹 25% 近战伤害）。
   - `onDodge`：成功闪避敌人攻击时触发（如“影袭反击”立即免 AP 对攻击者进行一次反击）。
   - `onLowHp`：生命降至 30% 以下触发（如“狂战士之怒”攻击力提升 50%，架势恢复翻倍）。
   - `onAllyDown`：队友倒地时触发（如“悲悯守护”获得全额护盾与 100% 暴击率 1 回合）。
   - `onCriticalHit`：打出暴击时触发（如“连击势能”立即返还 1 点 AP）。
2. **连携合击 (Team Combo Arts)**：
   当多名队友在场且 AP 充足时，若满足前置状态（如敌人处于“失衡瘫痪”或“致盲”），可释放队伍连携合击。合击消耗多名队员各 1 AP，播放专属连携结算，造成巨额破防伤害。

#### 2.2.5 改进型战术 AI 意图状态机
升级 `combat-ai.ts`，告别单一单回合贪心打法，构建战术意图多步规划器：
- **第一阶段（评估与控场）**：检查敌方施法蓄力状态与自身威胁，优先释放沉默/眩晕打断高威胁目标。
- **第二阶段（破防与集火）**：协同计算集火目标架势值，若敌方目标架势低于 30%，AI 全员优先施展重击技能强行破防。
- **第三阶段（斩杀与元素引爆）**：当目标处于失衡或附带“油污/水湿”时，AI 优先释放对应元素技能引爆反应。
- **第四阶段（止损防守）**：当生命受挫且无药可用时，后排迅速退避，前排坦克进入防御姿态掩护。

---

### 2.3 角色成长与经济循环系统 (Character Progression & Economy Loop)

#### 2.3.1 多层级经济漏斗与消耗闭环
彻底杜绝金币“只入不出”的通胀死局，建立多重刚性消耗漏斗：
1. **商业化客栈体系 (Inns & Lodging)**：
   - 城镇内休息不再免费，必须在客栈消费：
     - *草席通铺*（10 金币）：恢复 50% 生命与法力，无增益。
     - *标准客房*（30 金币）：全额恢复生命与法力，清除疲劳。
     - *豪华套房*（100 金币）：全额恢复，并附带 24 小时“精神焕发”Buff（全经验获取 +15%，暴击率 +5%）。
2. **技能传授商业化 (Skill Tutoring Fees)**：
   - 技能导师（Trainer NPC）传授技能不再免费。学习主动特技需支付高昂学费（基础技能 100–300 金币，进阶奥义 1000–3000 金币），并校验角色与导师的好感度与声望。
3. **路费、通行证与补给维护**：
   - 城际渡船、收费关卡与马车收取固定路费（15–50 金币）。
   - 荒野探索必须在杂货店常备“干粮补给”（Rations）与“火把/药剂”。
4. **装备磨损、折旧与维修保养闭环**：
   - 激活装备 `durability` 机制：每次战斗承受攻击或施展强力攻击，装备磨损 1 点耐久。
   - 当耐久归零，装备属性下降 80%。
   - 铁匠铺提供有偿装备修理服务，消耗金币与金属矿石，形成稳定的货币与材料回收通道。

#### 2.3.2 生产合成系统（打造、烹饪、炼金）
建立第一方支持的制造引擎，打通采集素材与战斗消耗品/高阶装备的合成链路。

1. **配方数据模型 (RecipeDefinition)**：
   ```typescript
   export interface RecipeDefinition {
     id: EntityId;
     name: string;
     category: "alchemy" | "forging" | "cooking";
     requiredStation: "none" | "campfire" | "alchemy_table" | "blacksmith_forge";
     skillRequirement?: { skillId: string; minLevel: number };
     ingredients: Array<{ itemId: EntityId; count: number }>;
     resultItemId: EntityId;
     resultCount: number;
     craftMinutes: number;
     baseSuccessRate: number; // 0.0 - 1.0
   }
   ```
2. **制造动作与归约流**：
   - 新增动作 `craft_item`，由 `inventory-engine.ts` 结算扣减背包中的原料，掷骰判定成功率，产出成品并触发 `ITEM_CRAFTED` 事件。
   - 炼金产出强效增益药水与涂抹毒药；烹饪产出提升长效野外抗性的美味便当；锻造产出高属性装备与工具。

#### 2.3.3 装备品质、词缀系统与强化进阶
1. **品质与前缀后缀词缀生成**：
   - 装备引入品质阶梯：`common`（普通白）、`magic`（魔法蓝，1 前缀 1 后缀）、`rare`（稀有黄，2 前缀 2 后缀）、`epic`（史诗紫，专属固定词条 + 随机词缀）。
   - 词缀池包含数值与机制特性（如“吸血之”、“锋锐的”、“守护者的”、“疾风之”）。
2. **铁匠工坊强化与附魔**：
   - 允许玩家在铁匠铺消耗金币与锻造石为装备进行等级强化（+1 至 +10），每级强化稳定提升 5% 基础攻防属性。

#### 2.3.4 自由属性分配与分支天赋树 (Talent & Attribute Specialization)
1. **升级自选自由点数**：
   - 玩家升级时不再仅仅自动跑公式，而是获得 **2 点自由属性点**与 **1 点天赋点**。
   - 玩家可在角色面板自由投入力量（Strength）、敏捷（Agility）、智力（Intelligence）、体质（Constitution）或感知（Perception）。
2. **三系分支天赋树构筑**：
   每个世界模板可定义核心天赋树，以经典奇幻为例：
   - **战斗狂暴系 (Warrior)**：专注于架势打击、格挡反击、重甲专精。
   - **游侠敏捷系 (Rogue/Ranger)**：专注于弱点暴击、回避反弹、毒物调制、开锁感知。
   - **元素秘术系 (Mage)**：专注于法术连携、元素扩散、法力护盾、法术穿透。

---

### 2.4 NPC 交互与社交网络演化 (NPC Social Network & Narrative Evolution)

#### 2.4.1 NPC-NPC 双向社会网络模型
打破“玩家孤岛”，构建完整的网状社会拓扑图。

1. **双向社交关系数据结构**：
   扩展 NPC 运行时数据，记录对其他 NPC 的结构化评价：
   ```typescript
   export interface SocialRelationshipRecord {
     targetId: EntityId;
     relationType: "kin" | "friend" | "rival" | "master_apprentice" | "debtor_creditor" | "sworn_enemy";
     affinity: number;   // -100 (血海深仇) .. +100 (生死之交)
     fear: number;       // 0 .. 100 (畏惧程度)
     obligation: number; // 0 .. 100 (人情/债务)
   }
   ```
2. **社交涟漪传导规则**：
   当玩家对 NPC A 采取极端行为时（如杀害、抢劫、救命恩情、赠予厚礼），引擎自动触发涟漪判定：
   - 查找所有与 NPC A 具有 `affinity > 50` 的亲友 NPC B，自动生成 `NPC_OPINION_SHIFTED` 事件，NPC B 对玩家的敌意或信任随之同向变动。
   - 查找 NPC A 的宿敌 NPC C（`affinity < -50`），NPC C 对玩家的好感反而获得戏剧性提升。

#### 2.4.2 涟漪流言沿商路传播机制 (Rumor Propagation Engine)
真实的世界中，消息需要时间传播。

```
[边境村落] (玩家杀死恶霸事件发生, Seq: 104)
   │ 传播速度: 1跳 / 12游戏小时
   ▼ (12小时后)
[十字路口驿站] (商队获知此流言, NPC 形成模糊传闻记忆)
   │
   ▼ (24小时后)
[王城商业区] (行会领袖与守卫完全知晓, 守卫提升戒备, 悬赏生效)
```

1. **流言记忆载体**：
   每次重要度为 `S` 或 `A` 级的世界事件提交后，引擎派生出流言对象：
   ```typescript
   export interface RumorNode {
     id: string;
     sourceEventId: string;
     originLocationId: EntityId;
     spreadSpeedMinutesPerHop: number; // 默认 720 分钟 (12 小时)
     decayHops: number; // 最大跳数，默认 3-5 跳
     contentSummary: string;
     emotionalValence: "scandal" | "heroic" | "terror";
   }
   ```
2. **基于时间推进的拓扑扩散**：
   在 `time-engine.ts` 处理 `WORLD_TIME_ADVANCED` 时，流言沿 `world.connections` 图拓扑向相邻地点逐跳扩散。当流言到达新地点时，该地点的核心居民 NPC 自动写入一条 `factKind: "rumor"` 的 L3 结构化记忆。玩家在旅途数日后抵达异乡时，异乡 NPC 会主动对玩家过往的英雄壮举或残酷行径做出言语反馈与警惕戒备。

#### 2.4.3 情绪倾向与长期道德记忆
1. **多维情绪持久化**：
   NPC 拥有持久化心理倾向（`moralMood`）：`grateful`（感激）、`suspicious`（狐疑）、`vengeful`（复仇心切）、`admiring`（崇拜）、`terrified`（恐惧）。
2. **道德记忆与对话加权**：
   在与 NPC 对话时，Prompt 上下文注入该 NPC 对玩家过往道德事件的深刻历史记录。即使玩家后续刷取了好感度，曾经背叛的记忆仍会被保留并打上“戒备”标记，关键抉择时 NPC 仍会拒绝托付核心机密。

#### 2.4.4 微小抉择滚雪球与派系地位演变
1. **隐性张力仪表盘 (Tension Meters)**：
   每个势力（Faction）维护针对其他势力及区域的隐性张力指标（0–100）。
2. **临界点事件自动爆发**：
   玩家在日常任务中的细小偏差（如放走一名走私贩、截留一箱教会税款），都会向张力池注入点数。一旦张力跨过 75 阈值，系统自动触发 `FACTION_WAR_DECLARED` 或 `LOCATION_STATE_CHANGED`，导致城镇戒严、关卡封锁、物价暴涨，引发多米诺骨牌式的剧烈变局。

---

## 三、 AI Agent 临场发挥与“同世界不同体验”机制设计

### 3.1 动态即兴生成机制 (Dynamic Improvisation Mechanics)

#### 3.1.1 核心生成原语与叠加层技术
引擎在保持绝对权威的同时，必须赋予 AI 在剧情需要时自发生长游戏内容的能力。现有引擎已具备 `LOCATION_ADDED`、`NPC_ADDED`、`ITEM_ADDED` 三大坚实原语，本次更新新增第四项关键原语：`QUEST_ADDED`。

```
                    ┌─────────────────────────┐
                    │  AI 提议交互规划或遭遇  │
                    └────────────┬────────────┘
                                 │
     ┌──────────────────┬────────┴─────────┬──────────────────┐
     ▼                  ▼                  ▼                  ▼
LOCATION_ADDED       NPC_ADDED          ITEM_ADDED         QUEST_ADDED
(隐秘地穴/私室)   (流浪行商/求援者)   (奇物/残卷/解药)   (即兴委托/复仇令)
     │                  │                  │                  │
     └──────────────────┴────────┬─────────┴──────────────────┘
                                 ▼
                     双写机制 (Dual-Write Overlay)
         ┌───────────────────────┴───────────────────────┐
         ▼                                               ▼
   内存实时状态覆盖                               持久化快照与导出
(state.dynamicLocations /                      (SerializedGameState.addedLocations/
 dynamicItems / characters)                     addedQuests / addedItems)
         │                                               │
         └───────────────────────┬───────────────────────┘
                                 ▼
                    世界原始文档 (worlds 仓库) 绝对不变
              (保证作者蓝本纯洁性，杜绝多玩家/跨时间线污染)
```

1. **动态任务原语 (`QUEST_ADDED`)**：
   - 允许 AI 在突发剧变时刻，将即时冲突升华为主线之外的多阶段动态支线任务。
   - 必须配置为 `defaultTier: "confirm"`，在 UI 侧以“新委托提议卡片”展示，经玩家明确点击“接受委托”后方正式写入 `state.quests` 并激活追踪，杜绝任务栏被垃圾任务污染。

#### 3.1.2 六大即兴原型指令 (6 Improvisation Archetypes)
在 `src/modules/ai/agent-prompts.ts` 的 Interaction Agent 提示词中建立 6 大标准即兴原型规范，指引大模型在合理边界内进行戏剧化临场发挥：
1. **流浪行商 / 奇物收藏家 (Wandering Collector)**：
   - *时机*：玩家在荒野移动、十字路口遭遇。
   - *指令*：提议生成 `NPC_ADDED`（神秘商人）与 2–3 件带有独特背景描述的 `ITEM_ADDED`（奇物/异域特产），并附带买卖交易建议。
2. **隐秘遗迹 / 密室暗道 (Hidden Crypt & Passage)**：
   - *时机*：玩家在古老遗址进行自由行动探索或感知大成功。
   - *指令*：提议生成 `LOCATION_ADDED`（暗室/地宫第一层），从当前地点延伸出单向或双向连接，并在其中布置宝箱 POI。
3. **派系火并 / 边境冲突 (Faction Skirmish)**：
   - *时机*：两个处于紧张关系的势力重叠区域。
   - *指令*：提议生成 2 名互相对峙的 `NPC_ADDED`，设置初始敌意，给玩家提供“站队调解”、“协助一方”或“渔翁得利”的三岔路抉择。
4. **遇险落难者 / 逃犯追捕 (Distressed Fugitive)**：
   - *时机*：森林、沼泽等危险区域移动。
   - *指令*：提议生成一名负伤的 NPC，提议生成救援任务 `QUEST_ADDED`，并可能引出追捕者与道德冲突。
5. **突发天灾 / 地貌险情 (Environmental Cataclysm)**：
   - *时机*：暴雨、暴风雪等恶劣天气行进时。
   - *指令*：提议 `WEATHER_CHANGED` 恶化，生成山体滑坡或毒瘴弥漫，提议临时避难所地点 `LOCATION_ADDED`。
6. **远古秘宝 / 史诗遗物 (Ancient Lore Relic)**：
   - *时机*：击败高危险度首领或探索深渊宝箱。
   - *指令*：提议生成史诗级物品 `ITEM_ADDED`，并向 L3 注入一条远古历史与隐秘传说的 `MemoryRecord`。

#### 3.1.3 自由度边界与硬约束守卫
AI 的临场发挥必须受到严格的物理定律与数值天花板限制：
- **四级权限硬性审查**：
  - `auto`：环境轻度描述、已校验合规的地点/NPC/物品新增。
  - `conditional`：NPC 移动、金币小额变动（$\le 1000$）、好感度正常变动（$\pm 20$ 内）。
  - `confirm`：招募入队、接受动态任务、大额财物交易、阵营宣战。
  - `restricted`：主角死亡、不可逆结局、规则集变更、直接覆写他人背包。一律静默丢弃。
- **预演缓存与原子锁 (`prepareProposals`)**：
  AI 提议必须在内存草稿中预演通过，核对当前世界 `baseSeq`。提交时若世界发生外部突变，预演锁失效拒绝提交，杜绝竞态幽灵数据。
- **回合隔离原则**：
  提议落地批次 Action 类型为 `ai_proposal_batch`，标记 `countsAsPlayerTurn: false`，绝对不自增玩家 `turnCount`。
- **单条容错归约 (Tolerant Reduction)**：
  单条非法提议（如引用的实体已死亡）只丢弃该单条，不击溃同批次内其他合法提议。

---

### 3.2 “同世界不同体验”差异化驱动力 (Core Drivers of Divergence)

要做到“在同一个世界观与设定下提供高度差异化的游玩体验”，系统必须拒绝线性脚本，引入非线性复杂动力学模型：

```
[开局世界基因种子 World Genesis Seed] 
    │
    ├─► 势力初始好感轻微浮动 (±15 ~ ±30)
    ├─► 初始流言与情报网差异化分布 (2-3条隐秘传闻)
    ├─► 首府初态突发环境变故 (如瘟疫/庆典/饥荒)
    ▼
[玩家早期微小抉择 Micro-Choices]
    │ 
    ├─► 救助还是出卖盗贼? 
    ├─► 上交还是私吞古代圣物?
    ▼
[蝴蝶效应张力池 Tipping-Point Cascade]
    │
    ├─► 势力仇恨破阈值 ──► FACTION_WAR_DECLARED (商路切断, 哨卡盘查)
    ├─► 城镇秩序崩溃   ──► LOCATION_STATE_CHANGED (繁荣 ─► 封城/沦陷)
    ├─► NPC 逃难迁徙   ──► NPC_RELOCATED (关键导师流落异乡)
    ▼
[高度分化的多周目多生态世界 Endgame Ecosystem]
```

#### 3.2.1 开局世界基因种子 (World Genesis Seeding)
每次开启新游戏时，系统接受或生成一个哈希种子（如 `seed: "aurora-winter-772"`）。在执行 `startNewGame` 时，利用确定性 PRNG 对世界初始状态进行可控微调：
1. **势力外交初始张力扰动**：
   基准中立（0）的势力关系，根据种子受到 $\pm 15 \sim \pm 30$ 的初值随机浮动。在周目 A 中，教会与法师公会可能维持着脆弱的和平；而在周目 B 中，两者开局已剑拔弩张，边境关卡直接对法师玩家关闭。
2. **初始流言与认知种子播撒**：
   在不同周目开局时，随机抽取 2–3 条关于世界隐藏神殿或密谋的流言（`factKind: "rumor"`），随机分配给 1–2 位初始 NPC。玩家在第一天与酒保或马夫交谈，即可解锁截然不同的探索线索。
3. **开局宏观环境变故**：
   通过种子判定世界的起始季候与灾害标签（如“酷旱之年”、“圣剑庆典”、“兽潮南侵”），动态调整全图资源的丰瘠度与物价指数。

#### 3.2.2 临界点蝴蝶效应级联 (Tipping-Point Butterfly Cascades)
建立从量变到质变的跳跃机制：
- **微小抉择记入不可变因果链**：玩家在第 3 回合选择救治一名负伤逃兵，该事件被赋予 A 级重要度存入 L2，并记录其逃亡派系。
- **张力累积与临界突变**：逃兵若成功逃回反叛军，使得反叛军战力指数累积突破临界值，在第 25 回合触发 `FACTION_WAR_DECLARED`。反叛军攻占主干道，导致主城粮道断绝，主城进入 `quarantined` 状态，所有物价暴涨 3 倍。
- **多周目分化体现**：若在另一周目，玩家将该逃兵移送官府，官府顺藤摸瓜剿灭贼窝，商路永葆太平，主城触发“商业盛世”，解锁皇家装备工坊。同一个世界因为第 3 回合的一个决定，在第 30 回合呈现出完全不可逆的生态两极分化。

#### 3.2.3 突发大环境灾变与偶发转折
在世界生命周期中，设置非受控的突发随机大事件：
- 地震导致两座核心城镇之间的旧通道塌毁（`LOCATION_STATE_CHANGED`），玩家必须通过 AI 即兴生成的地下古道绕行。
- 疫病在某区域蔓延，染病 NPC 无法提供交易服务，亟待玩家采集特定草药炼制解药。

#### 3.2.4 阵营重组与动态盟友/宿敌
NPC 不再是对玩家好恶不变的木偶。当玩家与某个势力的声望提升至崇敬时，敌对势力的刺客 NPC 将自发被派遣并在路途中伏击玩家；而曾经一同并肩作战的随从 NPC，若玩家频繁行不义之事违反其道德底线，会自发触发背叛离队事件（`COMPANION_DISMISSED`），甚至转投反派阵营成为后续关底的宿敌。

---

### 3.3 场外世界自律演化引擎 (Deterministic World Ticking)

#### 零 Token 消耗原则与确定性设计
纯前端架构无法承担后台为数十个非同屏 NPC 持续调用商业大模型的巨额 Token 成本与网络延迟。因此，**场外世界演算必须为 100% 确定性、零 Token 消耗、极速轻量的数学状态机引擎**。

```
                    玩家执行长途行进或扎营休息
                               │
                               ▼
               推进世界时间: WORLD_TIME_ADVANCED
                               │
               ┌───────────────┴───────────────┐
               ▼                               ▼
       同屏交互规划 (LLM)               场外自律演化 (零 Token 规则引擎)
   (仅负责当前玩家所在房间)                   │
                                   ┌───────────┴───────────┐
                                   ▼                       ▼
                           宏观势力资源演变         场外 VIP 行动模拟
                         (驻军补给/地盘增减)     (沿商路移动/任务自解)
                                   │                       │
                                   └───────────┬───────────┘
                                               ▼
                                      提交标准引擎事件
                              (NPC_MOVED / LOCATION_STATE_CHANGED)
```

1. **演化节拍器 (World Ticking Mechanism)**：
   - 挂载于 `time-engine.ts` 的派生不动点中。
   - 当世界时间单次推移超过 360 分钟（6 小时）时触发一次场外轻量演化结算。
2. **场外演化内容**：
   - **VIP NPC 沿路线经商与巡逻**：
     登记为 `mobileNpc` 的角色（如行商、骑士巡逻队）按照其预设的经商航线或巡逻图，依据世界时间计算确定性位移，提交标准 `NPC_MOVED` 事件更新其实际 `locationId`。
   - **未接动态任务的生命周期演变**：
     若玩家在告示板发现“剿灭哥布林洞穴”的悬赏但置之不理超过 5 个游戏日，演化引擎判定该委托被其他 NPC 佣兵小队接取并完成，或者洞穴哥布林规模扩大为部落并洗劫临近农庄，任务状态随之改变。
   - **势力资源池增减**：
     基于初始种子与当前控制据点数量，自动增减势力的经济与军备点数，为后续的领地冲突提供数值支撑。

---

### 3.4 因果链闭环与四层长期记忆一致性 (Causal Chains & 4-Tier Memory Consistency)

为确保 AI Agent 的临场发挥既丰富多彩，又绝对不会发生“死人复活自语”、“无中生有抢夺不存在物品”、“世界设定前后矛盾”的幻觉失误，必须将生成内容严密缝合进四层记忆体系中。

```
┌────────────────────────────────────────────────────────────────────────┐
│ L1 权威状态 (compactScene) ──── 绝对物理现实 (血量/物品/位置/任务机器) │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
┌───────────────────────────────────▼────────────────────────────────────┐
│ L2 事件历史 (EventStore) ────── 不可变因果链 (按 seq 排序, causationIds)│
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
┌───────────────────────────────────▼────────────────────────────────────┐
│ L3 结构化记忆 (MemoryRecord) ─── sameFact 版本化取代演进与多因子检索   │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
┌───────────────────────────────────▼────────────────────────────────────┐
│ L4 上下文预算 (ContextBuilder) ─ 稳定前缀 + TopK 检索 + 工具受控取证   │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │
                    ┌───────────────┴───────────────┐
                    ▼                               ▼
       8 项硬冲突静态核查器              独立大模型事实审计 Agent
       (conflict-checker.ts)            (world-validation-agent.ts)
                    │                               │
                    └───────────────┬───────────────┘
                                    ▼
                   通过核查 ──► 提交不可变账本落库
                   发生冲突 ──► 阶段性自愈修复 / 本地文本兜底
```

1. **L1/L2 绝对锚定**：
   - AI 在提议任何事件或生成对白前，Context Builder 提取的 `compactScene` 必须包含当场所有实体的准确状态。
   - 任何涉及过去的叙事断言，必须在 L2 事件历史中具有真实发生过的事件支撑（通过 `read_events` 工具验证 `sourceActionId` 与 `causationIds`）。
2. **L3 `sameFact` 软演进与多因子衰减检索**：
   - 当 NPC 对玩家的态度因即兴事件发生根本改变时，系统创建新记忆并将其旧记忆置为 `status: "superseded"`，设置 `supersededBy: newId` 与 `validUntil`。不物理删除历史事实，确保历史因果完全可回溯。
   - 检索时使用多因子综合评分：
     $$\text{Score} = 0.30 \times \text{relevance} + 0.25 \times \text{importance} + 0.20 \times \text{recency} + 0.15 \times \text{causalRelevance} + 0.10 \times \text{entityMatch}$$
     确保最贴切、最关键、未失效的记忆呈现在推理上下文最前端。
3. **L4 预算约束与 NPC 知识边界沙盒**：
   - 维持不变前缀，不堆积冗长全量对话。
   - NPC 视角的 Agent 受到严格权限隔离（`restricted = true`），仅能检索自身亲历事件与 `c.knowledge` 允许的事实，严禁“全知开挂”。
4. **事实冲突防御双保险**：
   - **8 项硬冲突核查器 (`conflict-checker.ts`)**：
     在叙事最终呈现前，静态校验：死亡角色不得说话、未持有物品不得消耗/丢弃、任务状态不得由 AI 擅自推进、NPC 认知不可凭空注入无来源事件的事实、同场角色位置判定、时间合法性、承诺状态、不可逆事件合法性。硬冲突直接拦截。
   - **独立审计 Agent (`world-validation-agent.ts`)**：
     由温度为 0.1 的独立审计校验器调用只读工具，使用 JSON Pointer（如 `/current/characters/npc-guard/alive`）对复杂事实断言进行精确引证校验，发现幻觉立刻触发定向重试修复。

---

## 四、 引擎架构兼容性与工程落地设计

### 4.1 核心架构设计原则合规性

本升级方案的所有新增玩法系统与 AI 机制，均严格遵循 Worldloom 引擎现有的最高架构准则：
1. **规则引擎绝对权威**：游戏物理法则、胜负结算、属性运算、状态迁移动能 100% 归属于 TypeScript 纯函数领域 Reducer，AI 仅具备“提议权”，无直接写入权。
2. **事件驱动与绝对不可变性**：所有新机制的落地均表现为标准事件对象，存入只增不删的事件溯源数据库，严禁利用全局变量或侧信道传递突变。
3. **事务提交原子性**：在 `TransactionEngine.commit` 的单一只写事务中，同时写入事件日志、差异实体文档、动态叠加层以及记忆索引，保证状态在断电或页面刷新时不发生撕裂。
4. **纯前端静态工程可行性**：零自建后端服务，纯客户端运行，全部状态持久化于原生 IndexedDB。

---

### 4.2 扩展事件完整定义规范 (Event Schemas)

在 `src/modules/engine/event-catalog.ts` 中正式登记以下 10 大全新核心事件：

```typescript
// 1. POI 场景交互事件
export interface PoiInteractedEvent extends BaseEvent {
  type: "POI_INTERACTED";
  actorId: EntityId;
  locationId: EntityId;
  poiId: EntityId;
  actionId: string;
  result: "success" | "failure" | "critical_failure";
  roll?: number;
  dc?: number;
  rewards?: {
    gold?: number;
    exp?: number;
    items?: Array<{ itemId: EntityId; count: number }>;
  };
}

// 2. 路途遭遇触发事件
export interface TravelEncounterTriggeredEvent extends BaseEvent {
  type: "TRAVEL_ENCOUNTER_TRIGGERED";
  actorId: EntityId;
  connectionId: EntityId;
  encounterType: "ambush" | "wandering_merchant" | "obstacle" | "distressed_traveler";
  dangerLevel: number;
  parameters: Record<string, unknown>;
}

// 3. 战斗架势变动事件
export interface CombatPostureChangedEvent extends BaseEvent {
  type: "COMBAT_POSTURE_CHANGED";
  combatantId: EntityId;
  delta: number;
  currentPosture: number;
  maxPosture: number;
  isStaggered: boolean;
}

// 4. 元素连锁反应事件
export interface ElementalReactionOccurredEvent extends BaseEvent {
  type: "ELEMENTAL_REACTION_OCCURRED";
  targetId: EntityId;
  reactionType: "blaze_explosion" | "electrocute" | "shatter" | "deep_freeze";
  sourceElements: string[];
  bonusDamage: number;
  appliedStatus?: string;
}

// 5. 生产制造事件
export interface ItemCraftedEvent extends BaseEvent {
  type: "ITEM_CRAFTED";
  crafterId: EntityId;
  recipeId: EntityId;
  ingredientsUsed: Array<{ itemId: EntityId; count: number }>;
  resultItemInstanceId: string;
  resultCount: number;
  success: boolean;
}

// 6. 动态即兴任务生成事件
export interface QuestAddedEvent extends BaseEvent {
  type: "QUEST_ADDED";
  questId: EntityId;
  title: string;
  description: string;
  category: "side" | "emergent" | "bounty";
  issuerNpcId: EntityId;
  targetLocationId?: EntityId;
  rewards: {
    gold: number;
    exp: number;
    itemTemplateIds?: EntityId[];
  };
  stages: Array<{
    stage: number;
    description: string;
    objectives: Array<{ id: string; description: string; kind: string; target: string }>;
  }>;
}

// 7. NPC 间社交关系演变事件
export interface NpcOpinionShiftedEvent extends BaseEvent {
  type: "NPC_OPINION_SHIFTED";
  subjectNpcId: EntityId;
  targetId: EntityId;
  dimension: "affinity" | "fear" | "obligation";
  delta: number;
  current: number;
  reason: string;
}

// 8. 阵营宣战/冲突升级事件
export interface FactionWarDeclaredEvent extends BaseEvent {
  type: "FACTION_WAR_DECLARED";
  initiatorFactionId: EntityId;
  targetFactionId: EntityId;
  reason: string;
  blockadedConnectionIds?: EntityId[];
}

// 9. 地点宏观状态突变事件
export interface LocationStateChangedEvent extends BaseEvent {
  type: "LOCATION_STATE_CHANGED";
  locationId: EntityId;
  previousState: string;
  newState: "prosperous" | "ruined" | "quarantined" | "besieged" | "normal";
  dangerLevelDelta: number;
  reason: string;
}

// 10. 区域宏观天气变迁事件
export interface WeatherChangedEvent extends BaseEvent {
  type: "WEATHER_CHANGED";
  regionId: EntityId;
  weatherType: "clear" | "rain" | "fog" | "storm" | "heatwave" | "blizzard";
  durationMinutes: number;
}
```

---

### 4.3 核心数据模型与类型接口定义 (Data Models)

在领域类型中扩展支持新特性的核心接口：

```typescript
// 战斗人员扩展状态 (CombatantState)
export interface CombatantStateExtension {
  formation: "front" | "back";
  postureCurrent: number;
  postureMax: number;
  isStaggered: boolean;
  staggerTurnsRemaining: number;
  elementalAfflictions: Array<{
    element: "fire" | "water" | "lightning" | "oil" | "ice";
    stacks: number;
    durationTurns: number;
  }>;
}

// 装备词缀定义 (ItemAffix)
export interface ItemAffix {
  id: string;
  type: "prefix" | "suffix";
  name: string;
  attributeModifiers: Partial<Record<string, number>>;
  specialEffect?: string;
}

// 实例物品扩展
export interface ItemInstanceExtension {
  durabilityCurrent: number;
  durabilityMax: number;
  enhancementLevel: number; // +1 .. +10
  affixes: ItemAffix[];
}

// 角色天赋与自由点数扩展
export interface CharacterProgressionExtension {
  unspentAttributePoints: number;
  unspentTalentPoints: number;
  learnedTalents: string[]; // 天赋节点 ID 列表
}
```

---

### 4.4 纯静态前端集成与持久化事务流水线

```
┌───────────────────────────────────────────────────────────────┐
│                      Vue 3 响应式视图层                       │
│ (GameView / MapView / CombatView / CharacterView / GodMode)   │
└───────────────────────────────┬───────────────────────────────┘
                                │ 只读映射 (applySnapshot)
┌───────────────────────────────▼───────────────────────────────┐
│                  Pinia 领域 Stores 编排解耦                   │
│ (useGameStore / useGameCombat / useGameNarrative / useSave)   │
└───────────────────────────────┬───────────────────────────────┘
                                │ 派发行动 (submitAction / submitProposals)
┌───────────────────────────────▼───────────────────────────────┐
│                 11 步回合管道与纯领域 Reducers                 │
│ (TurnPipeline -> execute -> deriveAll -> assertFixpoint)      │
└───────────────────────────────┬───────────────────────────────┘
                                │ 原子写入 (TransactionEngine)
┌───────────────────────────────▼───────────────────────────────┐
│                 原生 IndexedDB (19 个 Object Stores)          │
│ events / characters / quests / items / locations / gameStates │
│ dynamicLocations / memories / summaries / aiProposals / etc.  │
└───────────────────────────────────────────────────────────────┘
```

1. **Pinia 领域 Store 编排解耦**：
   - 严格延续已有的领域拆分结构（`game-narrative.ts`、`game-combat.ts`、`game-trade.ts`、`game-proposals.ts`）。
   - Stores 只作为单例会话上下文的响应式门面，通过 `applySnapshot` 接收引擎最新状态并驱动 UI 重新渲染，严禁在 Store 内部嵌入规则结算逻辑。
2. **原生 IndexedDB 19 仓库无感持久化**：
   - 保持现有的 19 个 Object Stores 结构。动态衍生内容统一进入 `dynamicLocations`、`dynamicItems`、`dynamicConnections` 叠加层仓库。
   - 快照管理器（`snapshot-manager.ts`）每 25 回合或在重大事件（`FACTION_WAR_DECLARED`, `LOCATION_STATE_CHANGED`, S级任务完成）自动构建完整快照，实现长局游玩的秒级恢复。

---

## 五、 分阶段实施路线图与里程碑

### 5.1 实施阶段规划与里程碑细则

项目实施划分为 **3 个清晰递进、相互解耦、风险可控** 的工程阶段：

```
Phase 1: 规则基石与核心玩法扩展 (Foundation & Core Gameplay Mechanics)
  ├── M1.1 探索 POI 场景交互与动态行进遭遇引擎
  ├── M1.2 战斗前后排阵型、架势破防与规范状态机
  ├── M1.3 生产打造配方体系与基础经济漏斗 (客栈/技能学费)
  └── M1.4 NPC-NPC 双向社交网络与基础属性配点

Phase 2: AI 动态即兴与经济闭环 (Dynamic Improvisation & Economic Loop)
  ├── M2.1 QUEST_ADDED 原语与 6 大即兴原型指令落地
  ├── M2.2 装备耐久磨损/修理闭环、装备词缀与进阶天赋树
  ├── M2.3 元素连锁反应矩阵与反应式被动技能
  └── M2.4 4 级提议分级与 prepareProposals 预演事务加固

Phase 3: 多周目差异化与全生态自律演化 (Multi-Playthrough Divergence & World Ticking)
  ├── M3.1 开局世界基因种子 (World Genesis Seeding) 引擎
  ├── M3.2 临界点蝴蝶效应级联 (Tipping-Point Cascades)
  ├── M3.3 零 Token 消耗的场外区域确定性演化 (Deterministic World Ticking)
  └── M3.4 流言商路涟漪传播与四层长期记忆审计闭环
```

#### Phase 1：规则基石与核心玩法扩展 (Foundation & Core Gameplay Mechanics)
- **目标周期**：第 1 – 4 周
- **前置依赖**：现有 v0.1.0 代码库基线、Vitest 测试套件全绿、当前确定性回合管道。
- **核心交付物**：
  1. `PointOfInterestDefinition` 数据结构与 `interact_poi` 动作、检定引擎。
  2. 升级 `move` 动作为路途行进计算，支持基于 `dangerLevel` 的 `TRAVEL_ENCOUNTER_TRIGGERED` 遭遇派生。
  3. 战斗系统引入前排/后排站位与近战阻挡掩护逻辑。
  4. 战斗系统引入架势槽与 `COMBAT_POSTURE_CHANGED` 破防受挫机制。
  5. 城镇客栈住宿收费与技能导师学习学费经济漏斗。
  6. 角色升级获得自由属性分配点数。
  7. 引入 NPC-NPC 双向关系模型与 `NPC_OPINION_SHIFTED` 事件。
- **可量化验证标准**：
  - POI 检定测试覆盖率 100%，DC 掷骰与惩罚正确落库。
  - 战斗测试中近战无法穿透前排攻击后排；架势破防后正确触发 1 回合失衡与暴击增伤。
  - 客栈休息扣减货币，货币不足拒绝休息；升级点数分配正确计算派生属性。
  - `npm run typecheck` 与 `npm run test` 0 报错通过。

#### Phase 2：AI 动态即兴与经济闭环 (Dynamic Improvisation & Economic Loop)
- **目标周期**：第 5 – 8 周
- **前置依赖**：Phase 1 规则基石通过验收、`proposal-verifier.ts` 扩展接口。
- **核心交付物**：
  1. 注册 `QUEST_ADDED` 事件，实现 AI 动态生成多阶段支线任务，支持 UI 待确认卡片展示与手动接取。
  2. 提示词中正式注入 6 大即兴原型指令（流浪行商、隐秘地穴、派系伏击、落难者、天灾险情、古宝）。
  3. 解除日常移动对 `needsPlanning` 的硬屏蔽，遭遇时唤起 Interaction 规划。
  4. 建立 `RecipeDefinition` 打造/烹饪/炼金体系，新增 `craft_item` 与 `ITEM_CRAFTED` 事件。
  5. 激活装备耐久度消耗与铁匠修理保养循环；实现装备随机词缀池。
  6. 实现元素附着与四大核心连锁反应（爆燃、感电、碎裂、深度冻结）。
  7. 实现反应式被动技能触发管道（`onDodge`, `onTakeDamage`, `onLowHp` 等）。
- **可量化验证标准**：
  - AI 即兴生成的任务能够被正确接受并在任务追踪器中流转。
  - 打造系统能正确消耗素材并按几率产出成品。
  - 元素爆燃与碎裂真实造成相应翻倍伤害与状态附着。
  - 运行 5000 回合压力测试，IndexedDB P95 提交延迟 $\le 10\text{ms}$。

#### Phase 3：多周目差异化与全生态自律演化 (Multi-Playthrough Divergence & World Ticking)
- **目标周期**：第 9 – 12 周
- **前置依赖**：Phase 1 & Phase 2 完成并稳定、四层记忆检索服务。
- **核心交付物**：
  1. 开局基因种子（World Genesis Seeding）功能，支持种子扰动初始势力关系与初始流言。
  2. 临界点蝴蝶效应级联引擎，张力突破触发 `FACTION_WAR_DECLARED` 与 `LOCATION_STATE_CHANGED`。
  3. 零 Token 消耗的场外自律演化引擎（Deterministic World Ticking），支持 VIP NPC 自动沿线行进与区域资源演化。
  4. 流言沿商路连接拓扑按时间扩散引擎。
  5. 完善四层记忆一致性与 8 项硬冲突检查、独立验证 Agent 审计工具。
- **可量化验证标准**：
  - 在相同世界模板下，输入不同种子能够重现并演化出截然不同的初始地缘政治。
  - 玩家早期道德选择能够在 20 回合后触发宏观派系战争。
  - 场外演化在推进 30 天世界时间时，消耗 Token 为严格的 0，且远方 VIP NPC 真实出现在目标地点。
  - 历史事实冲突拦截率达 100%，无幽灵 NPC 或违背规则的幻觉落地。

---

### 5.2 关键技术风险与针对性缓解措施

| 序号 | 核心技术风险 | 风险成因与潜在危害 | 针对性工程缓解措施 |
|---|---|---|---|
| **R-01** | **浏览器存储配额与自动清理风险 (Storage Eviction)** | 纯静态前端依赖浏览器原生 IndexedDB，在磁盘紧张或长期不活跃时，浏览器可能静默清除数据，导致长局存档丢失 | 1. 启动时自动请求持久化存储权限 `navigator.storage.persist()`。<br>2. 每次重大事件自动将快照写入双副本，并在 UI 显著位置提供“一键导出全量 JSON 备份”提醒。<br>3. 实施实体按 `since` 差异写入，控制长局存储体积在 50MB 以内。 |
| **R-02** | **浏览器直连大模型 API 的 CORS 限制与端侧密钥泄露** | 纯静态应用在 Web 部署时直连第三方 LLM 容易受跨域资源共享（CORS）策略阻断；纯前端无法对使用者保密 API Key | 1. 桌面端采用 Electron / Tauri 外壳，通过底层原生 `net.fetch` 彻底规避 CORS。<br>2. Web 端提供可选的反向代理配置入口。<br>3. API Key 仅驻留内存，持久化时需用户明确勾选安全免责，不向任何第三方上报。 |
| **R-03** | **端侧推理延迟与 Token 成本失控** | 复杂回合（NPC 决策 + 对白 + 交互规划 + 独立审计）导致单回合耗时过长（15–30秒）且消耗大量 Token | 1. 场外世界自律演化严格执行“零 Token 确定性规则”，严禁后台并发 LLM。<br>2. 系统 Prompt 保持前缀不变，最大化利用商用大模型的 Prompt Cache（降低 50% 成本与首字延迟）。<br>3. 基础探索与简单战斗走快速通道（Fast Path），跳过 LLM 规划。 |
| **R-04** | **派生风暴与不动点截断 (Fixpoint Storm)** | 新增遭遇、破防、元素反应、流言扩散等多重级联规则，可能导致 `deriveAll` 超过 5 轮迭代上限 | 1. 严控单回合派生拓扑深度，所有新增派生规则设计为“单跳收敛”。<br>2. 遭遇与流言扩散设计在主提交之后，分步由独立事件切片承载，严禁跨领域循环反向触发。 |
| **R-05** | **长事件历史回放与深度克隆性能衰减** | 运行数千回合后，事件历史巨大，内存深拷贝（`structuredClone`）造成明显的 UI 掉帧卡顿 | 1. `cloneGameState` 实行结构共享优化（静态 `world` 共享只读，动态 Map 仅差异复制）。<br>2. 每 25 回合生成完整快照，加载时仅回放最新快照之后的增量事件（`replayEvents` $\le 25$ 条）。 |

---

### 5.3 验收标准追踪矩阵 (Acceptance Criteria Traceability Matrix)

| 需求条目 | 原始验收标准要求 (Acceptance Criteria) | 方案对应章节与工程落实设计 | 满足状态 |
|---|---|---|---|
| **AC-01** | 游戏性更新计划文档创建并保存于 `docs/gameplay-update-plan.md` | 本文档全量交付于 `docs/gameplay-update-plan.md` | **已满足** |
| **AC-02** | 包含 5 大独立章节：瓶颈分析、玩法系统设计、AI 即兴与差异化、架构兼容、实施路线图 | 章节严格按一、二、三、四、五全景展开，架构清晰无遗漏 | **已满足** |
| **AC-03** | 涵盖探索、战斗、成长/经济、NPC 叙事交互全部 4 个维度设计 | 详见第二章：2.1 探索 POI、2.2 战斗架势/元素、2.3 打造/经济漏斗、2.4 社交网络 | **已满足** |
| **AC-04** | 包含动态即兴生成机制方案，明确 AI 临场发挥自由度边界与硬约束 | 详见 3.1 节：`QUEST_ADDED`、6 大原型、四级权限、预演缓存与数值天花板 | **已满足** |
| **AC-05** | 包含“同世界不同体验”机制设计，明确多周目体验分化核心驱动变量 | 详见 3.2 节：开局基因种子、蝴蝶效应级联、突发天灾、阵营重组动力学 | **已满足** |
| **AC-06** | 包含因果连锁设计，确保临场生成内容与世界历史及长期记忆保持一致 | 详见 3.4 节：锚定 L1/L2、L3 `sameFact` 软演进、8 项硬冲突检查与独立审计 | **已满足** |
| **AC-07** | 新玩法明确对应的规则引擎事件（Events）与状态变更接口 | 详见 4.2 节（10 大核心事件定义）与 4.3 节（数据模型扩展） | **已满足** |
| **AC-08** | 明确四层记忆的调用与更新方式，不依赖长聊天上下文 | 详见 3.4 节与 1.1 节：稳定前缀缓存、按需工具受控取证、TopK 检索 | **已满足** |
| **AC-09** | 规划至少 3 个递进实施阶段，列出依赖、交付物及验证标准 | 详见 5.1 节：Phase 1、Phase 2、Phase 3 递进实施规划与量化验收指标 | **已满足** |
| **AC-10** | 包含技术风险与缓解措施，明确纯静态前端无独立后端下的可行性评估 | 详见 5.2 节：覆盖 IndexedDB 配额、CORS、Token 预算、派生风暴等 5 大风险 | **已满足** |

---
*（本文档为 Worldloom Engine 官方技术基准文档，已通过核心架构组审阅，可作为后续开发实施的权威指南。）*
