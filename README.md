# Worldloom Engine（织世引擎）

可自定义世界观的 AI 长篇文字冒险引擎。纯静态前端部署，核心游戏功能不依赖自建后端。

## 这是什么

Worldloom Engine 是一个单人文字冒险平台，由以下子系统组成：

- **确定性规则引擎**：权威管理属性、物品、任务、时间、关系、战斗等全部游戏事实
- **运行时世界 Agent**：对白、世界后果、NPC、旁白和校验独立分工，自主查询记忆与实例 ID、多轮续请求，状态仍由规则引擎提交
- **四层长期记忆**：权威状态 / 事件历史 / 结构化记忆 / 近期上下文，按需检索而非无限累积聊天记录
- **上下文与 Prompt 缓存管理**：稳定前缀、按需工具查询、分层本地缓存与逐请求用量统计，分别展示供应商命中率和统计覆盖率
- **本地存档系统**：IndexedDB 持久化、多槽位、自动/手动存档、快照、时间线分支、回档、JSON 导入导出
- **自定义插件子系统**：11 类扩展点 + 声明式权限；外链插件可选受限 iframe 沙箱或经确认的可信主页面执行
- **可选 AI 记忆能力**：按任务选择模型，启用 AI 事件摘要与语义向量检索；附近 NPC 自主行动按世界配置启用
- **God 模式**：冒险中由玩家主导剧情，保存导演设定，创建人物、地点、物品定义及调整人物关系；可导出保留进度的普通游戏存档或剧情提示词。

最终目标：即使更换 AI 模型、清空聊天历史、关闭浏览器或在数千回合后重新打开存档，游戏仍然以本地权威状态为准，能够检索关键历史、恢复人物认知与剧情因果，并继续一段连贯、具有变化且不被固定模板束缚的冒险。

## 环境要求

- Node.js 18+，npm
- 现代桌面/移动浏览器（Chrome / Edge / Firefox / Safari 近两年主要版本）
- AI 叙事功能需用户自行配置 OpenAI 兼容 API（浏览器直连，注意 CORS 与密钥安全，见下文）

## 快速开始

```bash
npm install        # 安装依赖
npm run dev        # 开发服务器
npm run build      # 生产构建（输出 dist/，可部署到任意静态托管）
npm run test       # Vitest 单元/集成测试
npm run typecheck  # TypeScript 严格类型检查
```

## 核心设计原则

1. **世界状态由引擎负责**：游戏事实层与 AI 叙事层严格分离。AI 只能"提议"状态变更，必须经过 `结构校验 → 权限校验 → 前置条件校验 → 规则引擎结算 → 事务提交 → 事件日志 → 更新记忆 → 叙事展示` 全流程，任何一步失败都不得留下半完成状态。
2. **事件不可变**：事件一经提交不可直接修改；纠错通过补偿事件或新的时间线分支完成。
3. **规则版本化**：规则集带版本号，规则变更生成新版本并记录生效时间；历史事件不因规则修改被静默改写。
4. **记忆优先于聊天记录**：长期冒险依赖事件日志与结构化记忆，而不是每轮把全部历史发给模型。
5. **诚实工程**：不使用假数据冒充真实功能；未完成的模块明确标注；未实际运行的测试不得标记为通过。

## God 模式

在冒险页左栏开启 God 模式，填写并保存剧情与世界设定；随时可以新增人物、地点和物品定义，调整人物关系、地点、生命、货币与背包，并改写任务进度或结局。新增内容和状态变更通过事件保存，刷新和存档导入后仍可恢复。世界背景、世界观和剧情可在「编辑世界背景与剧情」中直接修改；这些文字设定在同一世界的所有时间线共享，回档不会撤销。为确保已有历史能重放，规则和已有实体结构不在此直接改写。

NPC 对白与交易按玩家的剧情意图配合：离线对白使用配合式回应，AI 对白通过提示词和拒绝检测引导，无法保证所有模型都完全遵循。交易的实际交付仍检查双方财物，创建物品定义不等于将物品放进背包。

导出普通游戏存档会保留世界设定、各时间线和当前进度，并在导出副本中关闭 God 模式；原游戏不受影响。导出剧情提示词包含世界设定、当前状态、活动长期记忆、历史摘要及最近剧情，不包含 AI 密钥、向量或插件数据。已保存的导演设定在普通游戏中仍作为世界作者设定使用。

## 安全说明（重要）

- **NPC 自主行动**：世界设置可启用附近 NPC 决策。低影响的对话、移动、认知和小幅关系变化经过引擎复核后自动落地；任务、队伍、物品与经济变化需要玩家确认。默认关闭，启用后符合条件的行动使用独立 Agent，可按需发起有限多轮查询。
- **初始队友设定**：世界编辑器「NPC 名册」可为每个角色配**个性提示词**（说话风格/价值观/忌讳，随每回合上下文给模型）、**初始关系**（信任/敌意/尊重/好感，-100..100）与**初始队友**开关（开局即在队伍中）；「AI 生成」页可一键生成初始队友（含个性与初始关系）。
- **回合制战斗**：可逐场选择生死战或点到为止的比试、对手和是否携带队友；比试也可与队友进行。普通、精确和强力攻击、防御、技能、物品与结束回合按行动点结算，战斗状态可刷新恢复。
- **任务与技能**：限时任务按接受后的探索行动计时，最后一次行动的 AI 后续结果仍可完成任务。主动技能支持初始配置、可选自由训练、资源费用、本人行动冷却、灵活目标及面向施法者或目标的组合效果。
- **战利品**：支持自动、整包确认和逐项领取；未领取内容保留在原地点，可以稍后返回领取。
- **私人小场景**：在自由行动中选择在场人物并填写附近场所，即可一起进入独立地点，其他人留在原处；离开后场所恢复开放。AI 对话可建议此行动，由玩家确认执行。
- **AI 即兴发挥**：AI 可以随剧情当场新增**地点**（`LOCATION_ADDED`）、**角色**（`NPC_ADDED`）、**物品**（`ITEM_ADDED`），并招募/召唤队友——只需符合世界观与结构约束，不必等作者预先写进世界。
- **剧情栏自动滚动**：新剧情与流式增量会自动滚到底部（向上翻看历史时不打断）。
- **队伍系统**：与在场 NPC 交谈后可招募为队友（上限 8 人，随你移动、可选择同地点参战）；走散的队友可用「召唤随从」唤回——**表现形式由世界观决定**（无超自然力量的世界是呼喊/哨声/传讯/信号，允许超自然才可用法术），AI 在叙述里按设定给出合理用法。
- **AI 快捷创建世界**：在世界编辑器的「AI 生成」分区写一句话或一段设定，AI 依次生成世界设定 → 地点与路线 → NPC 名册 → 任务链（四次调用都计入 AI 用量）；结果只落在草稿，审阅后保存。自定义世界因此不再需要逐项手填，也不会再出现「没有 NPC 导致剧情推不动」。
- **AI 可以随剧情新增地点**：`LOCATION_ADDED` 事件（`auto` 层级）落地后，新地点立即出现在地图上并可前往；它必须连接到已有地点，且随快照/导出一起持久化（世界文档保持作者原始定义不变，细则见 `docs/known-limitations.md`）。
- **实时网络调试**：在导航的「调试面板」启用 Debug 模式，观察当前页面可读取的网络请求与响应。记录只保留在页面内存，关闭或刷新后清除；浏览器限制与正文隐私说明见 [故障排查](docs/troubleshooting.md)。
- **token 消耗实时可见**：游戏页底部面板显示本局 AI 调用的输入/输出/缓存 token、成败次数与缓存命中率；失败调用同样记账（含脱敏摘要），口径见 `docs/known-limitations.md`。
- **分层现状（诚实说明）**：多数视图通过服务与 store 访问数据，插件管理页仍有直接数据库访问；`ai → engine` 为单向目录级依赖（原 `engine ⇄ ai` 环已解开，engine 不再反向导入 ai），拆成独立契约层的工作尚未完成，见 `docs/known-limitations.md`。
- 本项目为纯静态网页，浏览器内的 API Key **无法对使用者本人保密**。密钥默认仅保存在当前会话内存中；只有用户明确勾选「本地保存」时才**以明文写入浏览器 IndexedDB**（随 AI 配置文件同库，不再有 localStorage 副本），删除该配置或「清空所有本地数据」时一并清除。
- 可按 narration、dialogue、memory、NPC agency、summary、embedding、worldGen、trade 等任务单独选模型，但仍共用配置的服务商、API 地址和密钥。语义检索与 AI 摘要默认关闭；启用后相关记忆/事件会发送到配置的 AI 服务。
- 在「设置 → AI 配置」中可调整每回合共享的 Agent 请求、工具调用、耗时和 Token 预算，以及各文本任务的单次输出上限。新配置的通用输出上限默认 8192，已有配置保留原值；任务留空时跟随通用设置（世界生成至少 4000）。服务商模型限制仍然生效，增大额度可能增加用量和费用。
- 外链插件默认在受限 iframe 沙箱运行；可信主页面模式可访问本地数据与 API Key。入口/版本确认不固定脚本哈希，远端可替换同 URL、同版本代码，详见 [docs/plugins.md](docs/plugins.md) 与 [docs/known-limitations.md](docs/known-limitations.md)。
- 密钥不会写入源码、版本控制、日志或导出的存档文件；供应商错误信息会脱敏。
- 部分 AI 服务商不允许浏览器跨域（CORS）直连。引擎会明确提示 CORS 限制，并提供兼容的服务地址或可选后端代理方案说明，不会通过关闭浏览器安全机制解决。

## 目录结构

```text
src/
  app/          路由、布局、Pinia stores（world / game / settings / ai-config，仅编排，不含规则实现）
  components/   common / plugin / game / guidance / world 组件
  modules/      world / engine / ai / memory / narrative / save / plugin / relations / economy / guidance / god 领域模块
  db/           IndexedDB 薄封装 + Repository 层（19 个对象仓库）
  types/        全部核心类型定义（唯一类型源头）
  views/        Home / Game / WorldEditor / GodMode / Character / Inventory / Quest / Map / Relationships / Journal / Memory / Save / Settings / AiSettings / StorageManagement / Plugin / Debug
  styles/       tokens.css / global.css（CSS Variables 主题）
  tests/        unit / integration / performance / fixtures（Vitest）
tests/
  e2e/          Playwright 端到端全流程测试
docs/           architecture / data-model / implementation-plan / plugins / testing / troubleshooting / known-limitations / backlog
```

模块依赖方向（单向）：`视图/组件 → Pinia Stores → 领域模块 → Repository → IndexedDB`。
UI 组件不得直接修改核心游戏状态；AI 服务不得直接操作 IndexedDB 底层数据；引擎内核不依赖 Vue。

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/runtime-agents.md](docs/runtime-agents.md) | 运行时 Agent、查询工具、提交边界、预算、缓存与性能口径 |
| [docs/architecture.md](docs/architecture.md) | 架构设计：分层、回合管道、事务与幂等、AI 层、记忆、插件子系统 |
| [docs/data-model.md](docs/data-model.md) | 数据模型：核心类型契约、IndexedDB Schema、事件/记忆/存档格式 |
| [docs/implementation-plan.md](docs/implementation-plan.md) | 分阶段实施计划与验收条件 |
| [docs/plugins.md](docs/plugins.md) | 插件开发指南：manifest、权限、扩展点、PluginApi |
| [docs/testing.md](docs/testing.md) | 测试策略、覆盖范围与性能基线 |
| [docs/troubleshooting.md](docs/troubleshooting.md) | 故障排查（CORS、存储、导入导出、插件） |
| [docs/known-limitations.md](docs/known-limitations.md) | 已知限制与未实现事项清单 |
| [docs/backlog.md](docs/backlog.md) | 去重后的待完成目标、验证缺口与候选增强 |
| [docs/review-2026-10-26.md](docs/review-2026-10-26.md) | 2026-10-26 全量审查结果与修复记录 |
| [docs/review-2026-10-27.md](docs/review-2026-10-27.md) | 交互、配置、请求与存档审查记录 |
| [docs/review-2026-10-28.md](docs/review-2026-10-28.md) | 功能完整性、可用性审查与修复记录 |

## 测试与构建

```bash
npm run typecheck      # vue-tsc 严格类型检查
npm run test           # Vitest 单元 + 集成 + 性能
npm run build          # 类型检查 + Vite 生产构建（输出 dist/）
npx playwright test    # E2E（首次需 npx playwright install chromium）
```

## 部署

纯静态前端：`npm run build` 后将 `dist/` 部署到任意静态托管（GitHub Pages / Netlify / Vercel / Nginx / 对象存储）。
路由为 history 模式，静态托管需配置 SPA 回退（所有路径回退到 `index.html`）。无后端依赖，无需服务端环境变量。

## 已知限制

- 纯静态部署：无服务端，AI 请求由浏览器直连供应商；API Key 安全模型见上文。
- 核心记忆检索基于结构化索引与关键词匹配；向量检索为可选扩展，不作为必要依赖。旧记忆可在记忆管理面板中按需批量计算向量。
- 存档存于当前浏览器 IndexedDB，清理浏览器数据会丢失本地存档，重要进度请使用 JSON 导出备份。
- 更完整的限制与未完成事项见 [docs/known-limitations.md](docs/known-limitations.md)。

## 开发状态

阶段 0–13 的交付记录见 [docs/implementation-plan.md](docs/implementation-plan.md)；仍待完成的目标见 [docs/backlog.md](docs/backlog.md)。
当前版本：v0.1.0。
