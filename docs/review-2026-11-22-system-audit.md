# 织世引擎全系统并行审查｜2026-11-22

审查对象为 `Worldloom Engine 0.1.0` 当前工作区，提交 `95df87549f9aa9ec17338ea1cc5de4370ee88a45`。开始时 Git 显示 251 个已跟踪文件有改动，忽略行尾 CR 后无内容差异，暂存区为空。在独立快照中按锁文件执行 `npm ci`，基线验证使用 Windows Node 24.11.1、Vite 6.4.4、Vitest 3.2.7、Playwright 1.64.0 与 Electron 45.1.0。部分定向故障验证使用 Node 22.22.1 与 fake-indexeddb。

**发布建议。** 将存档一致性、回合提交与叙事、桌面 AI 作为下一次稳定性更新的发布门槛。跨标签读档、旧快照复活和并发导入涉及已确认的状态损坏，应先于编辑体验、依赖大版本迁移和新增玩法。历史事件与快照的来源校验应统一，事件溯源与离线游玩的现有架构可用于修复验收。

三个子代理按两轮完成六个专项，主代理负责工程文档、遗留计划、全量测试、真实浏览器长局和高优先级复核。执行过程中只新增本报告，业务修复以报告的验收条件为输入。

## 验证基线

| 验证 | 本轮结果 |
|---|---|
| 锁文件安装、类型检查与 Web 生产构建 | 通过。Web 主入口 649.32 kB，gzip 220.34 kB。 |
| Vitest | 首跑 142 个文件，1214/1215 通过。唯一失败为危险路线测试在 10 次抽样里没有遇到事件。此断言依赖夹具生成的世界/地点 ID，迭代次数内允许出现全部未触发的合法随机输出。第二次完整运行 142 个文件、1215/1215 通过。见工程测试部分。 |
| Playwright | 17 个 spec，**29/29 通过**。包含多标签简单写入冲突、沙箱插件、移动布局、战斗恢复和导入等正常链路。 |
| Windows Electron | 使用缓存的锁定版本运行时在干净快照完成 Windows x64 解包打包，已启动应用并验证 preload 和系统加密接口。实测密钥保存及冷启动恢复失败。签名、安装向导与真实供应商未纳入本轮验收。 |
| 依赖审计 | 锁文件全量 13 个受影响包条目，其中 3 个 critical（`happy-dom`、`vitest`、`tinypool`）；`--omit=dev` 为 0。桌面包内运行时另行跟踪 Electron 安全补丁。 |

定向探针使用自建世界、模拟模型响应、独立数据库和测试占位凭据。定向测试数与全量套件有重叠。运行确认指在真实或隔离运行环境执行并观察到结果，源码确认指已沿生产调用链复核，待验证指尚缺运行或入口证据。本轮未确认达到 P0 条件的全局阻断；以下 P1 会影响核心流程、数据完整性或权限边界，P2 为局部缺陷或性能问题，P3 为后续工程改善。

## 问题台账与验收

### P1｜先处理数据和可玩性

| 问题 | 证据与影响 | 建议与验收 |
|---|---|---|
| 跨标签读档和陈旧运行时提交 | **运行确认，已交叉复核。** 读取事件之后并发推进状态头，旧回放结果可拿新序号继续写。两次休息均落事件，合计应推进 3 小时，结果只推进 2 小时。最外层序号唯一约束拦不住这种提交。 [读档](../src/modules/engine/turn-pipeline.ts#L619) · [提交](../src/modules/engine/transaction-engine.ts#L63) | 同一只读事务获取恢复材料。写事务按基准尾事件或单调修订号做比较，覆盖同序号异历史及删除中的时间线。两个标签的合法行动要么都反映到重放状态，要么明确返回需要重载。 |
| 回档后旧快照复活，分支会信任损坏快照 | **运行确认，已交叉复核。** 旧标签可在回档后提交手动快照；新事件复用旧序号后，刷新可能采用弃置历史。父线拒绝的坏摘要快照在创建分支时被重新签名并被加载。 [快照写入](../src/modules/save/snapshot-manager.ts#L57) · [分支继承](../src/modules/save/timeline-manager.ts#L349) | 把快照绑定到可核验的事件尾与修订。创建、选择和分支继承共用摘要算法、结构及来源校验，失败时回退到较早有效快照或重放。回档后保留新选择，父子在同一有效历史前缀重放结果相同。 |
| 并发导入误删成功结果，失败导入残留 | **运行确认，已交叉复核。** 两次首次导入同一份存档时可共用世界/时间线 ID，失败方补偿删除了成功方返回的世界。插件记录查询失败还能留下已发布的世界和事件，缺状态头。 [导入分配 ID](../src/modules/save/save-service.ts#L548) · [回滚](../src/modules/save/save-service.ts#L437) · [插件查询](../src/modules/save/save-service.ts#L695) | 原子占位或独立暂存 ID，完成后统一发布。回滚只清理本次写入。注入批次失败、插件查询失败和并发首次导入，验证成功方可刷新续玩、失败方无可见残留。 |
| 清空数据后活动会话能写回旧时间线 | **Chromium 运行确认，已复核清空与提交入口。** 界面报告清空后库内世界数为 0，同一会话仍可继续休息，并向已删除时间线写出 9 条孤立事件。 [设置页](../src/views/SettingsView.vue#L51) · [清空服务](../src/modules/save/maintenance-service.ts#L29) · [会话复用](../src/app/stores/game.ts#L426) | 清空后停止后台任务、销毁当前运行时并通知其他标签。提交事务拒绝不存在或过期的世界和时间线。级联删除复用同一规则。验证同标签、其他标签、悬挂任务、删除中断与清空后新建世界。 [级联删除](../src/modules/save/cascade-delete-service.ts#L65) |
| 首次建局中途失败会保留半成品 | **运行确认，已复核初始化与恢复入口。** 首个 NPC 写入失败后，重进会把仅创建玩家的时间线标为就绪，名册 NPC 缺失。 [初始化](../src/modules/engine/turn-pipeline.ts#L351) · [恢复](../src/modules/engine/turn-pipeline.ts#L619) | 统一初始化事务，或以显式状态记录进度并可幂等续作。首名和中段 NPC 写入失败后重进，应完成整套初始化，玩家与各名册成员各出现一次。 |
| POI 修改共享定义，影响回滚和重放 | **运行确认，已复核读写入口。** 一次失败可导致本页宝箱被消耗却无奖励。已获奖励的 POI 在快照恢复后可能再次领取，与全日志重放结果不同。 [世界归约](../src/modules/engine/reducers/world-reducer.ts#L232) · [POI 行动](../src/modules/engine/core-action-types.ts) | 耗尽状态放在时间线运行时数据并纳入快照。保留合法旧数据读取。测试失败回滚、正常领取、刷新、两条分支各自消费和全量重放一致。 |
| 两个收集承诺可锁住回合 | **运行确认，已交叉复核。** 两份承诺各需一种同样物品时，第一件会被两条派生同时扣除，整个回合中止。NPC 交易承诺缺少报酬来源扣减或托管。 [承诺派生](../src/modules/engine/promise-engine.ts#L31) · [交易合同](../src/modules/engine/negotiated-trade.ts#L53) | 按稳定顺序分配可用库存，分开 NPC 托管和作者的系统任务奖赏。获得第一件应成功落账且最多满足一份承诺，重复重放不会多扣或多发。 |
| 行动已持久化，叙事失败却提示行动失败 | **运行确认，已交叉复核。** 叙事写库故障后，休息实际推进，返回却失败，玩家再点会产生第二回合。 [状态提交](../src/app/stores/game.ts#L591) · [叙事写库](../src/app/stores/game-narrative.ts#L363) | 单独报告提交与叙事结果，展示可按同一条目继续的叙事恢复。分别注入提议失效写入和叙事写入失败，重复点恢复只能重做后处理。 |
| 跨世界或分支重试叙事会引用旧事件 | **运行确认，已交叉复核。** 切世界后沿用旧行动和事件，删除新世界开场，再写入指向旧世界的故事。 [会话切换](../src/app/stores/game.ts#L426) · [重试](../src/app/stores/game-narrative.ts#L381) | 按世界、时间线、回合和条目绑定替换，成功落库后才替换旧条目。覆盖换世界、换分支、回档、并发切页与替换写入失败。 |
| 纠错和长期反思会穿越回档边界 | **运行确认，已交叉复核。** 回档后短期纠错与长期规则仍可读取。迟到摘要可沿复用的事件序号被重新检索。源码还表明诊断可能引用撤销回合，再进入叙事或记忆整理。 [回档](../src/modules/save/timeline-manager.ts#L119) · [短期纠错](../src/modules/memory/error-correction-service.ts#L28) · [规则读取](../src/modules/memory/error-correction-service.ts#L270) · [生成注入](../src/app/stores/game-narrative.ts#L185) | 纠错和诊断绑定来源回合/事件及版本。回档时裁剪，后台写入再次核验来源。保留目标前仍有效的条目，撤销后产生的数据从模型出站消息中消失。 |
| 陈旧检索可重新写回已经回档删除的记忆 | **运行确认，已交叉复核。** 查到记忆会异步全记录更新访问时间。旧标签能把已删除的记忆写回，即使其来源事件已不在当前历史。精读入口也缺少与关键词相同的事件范围检查。 [访问时间写入](../src/modules/memory/memory-service.ts#L175) · [Agent 工具](../src/modules/ai/agent-tools.ts#L192) | 事务内只更新仍存在且匹配当前修订的字段。统一判断有效期、时间线与事件来源，覆盖 seq=0、历史记录缺 seq、按 ID 精读和陈旧标签。 |
| 桌面配置已保存却不可用 | **运行确认，已交叉复核。** 包内 preload 和系统加密可用，保存密钥后或重启直进生成页显示 AI 未配置，先打开 AI 设置后恢复。同步凭据路径可能把加密存储值交给适配器回填；加密失败存在明文回退。 [异步预解密](../src/app/stores/ai-config.ts#L69) · [保存](../src/app/stores/ai-config.ts#L169) · [解析](../src/modules/ai/ai-config-resolver.ts#L148) · [加密行为](../src/modules/ai/secure-config.ts#L42) | 在生产配置入口统一异步解密，适配器只收解析后的凭据，明示系统无法加密时的可用存储方式。保存后、冷启动、修改参数和加密不可用均需走包内测试。 |
| 桌面流式交付和取消生命周期失效 | **源码交叉确认，上一轮同时使用模拟 IPC 验证。** 渲染端收到流事件后仍等待主进程读到 EOF 才交付响应。非流式取消和超时未转发，预先取消的流还可能发出请求。 [主进程](../electron/main.ts#L154) · [渲染进程](../src/modules/ai/electron-fetch-proxy.ts#L98) · [现有时序模拟](../src/tests/unit/ai/electron-fetch-proxy.test.ts#L98) | 收到响应头即交付流，主进程统一登记请求、传递中止与截止时间、释放监听器。打包测试使用受控响应，断言首块早于 EOF，取消后不再读取，连接错误能结束。 |
| 插件升级失败仍发布新版本 | **运行确认，已交叉复核。** 缺迁移器会留下新版 manifest 和旧版数据，重试被已安装判断拦下。跨世界分别提交，沙箱写入的 schema 版本也缺少正确接线。 [升级顺序](../src/modules/plugin/plugin-manager.ts#L351) · [迁移](../src/modules/plugin/plugin-migration.ts#L127) · [沙箱存储](../src/modules/plugin/sandbox-module.ts#L30) | 先校验全部数据及迁移结果，再统一发布数据与 manifest；失败时保留旧状态和授权。覆盖第二个世界失败、同版本重试、沙箱版本和并发升级。 |
| 同视图切换分支时 Store 保持旧时间线 | **浏览器运行确认，已复核路由调用。** 在角色页改变时间线查询参数，URL 指向分支，Store 仍在主线。其他仅在挂载时读取路由的游戏子页也需检查。 [角色页](../src/views/CharacterView.vue#L15) · [战斗页](../src/views/CombatView.vue#L29) · [日志页](../src/views/JournalView.vue#L24) | 用统一入口监听世界和时间线两个参数，切换时取消旧异步任务，忽略迟到结果。覆盖角色、日志、背包和其他视图的主线/分支切换，并核对随后操作写入的时间线。 |
| 世界编辑器同路由切换保留前一个草稿 | **浏览器与源码交叉确认。** 编辑组件按初次挂载加载世界，单页导航更换世界 ID 时没有相同的草稿重载和未保存保护。保存仍取原草稿 ID。 [草稿守卫](../src/views/WorldEditorView.vue#L63) · [加载与保存](../src/views/WorldEditorView.vue#L226) | 按路由世界参数应用草稿离开和重载逻辑。验证取消切换、确认切换、新世界草稿显示和保存归属。 |

### P2/P3｜规则边界、速度与发布工程

| 问题 | 证据、建议与验收 |
|---|---|
| 战斗敌先手时中毒重复结算 | **运行确认。** 开战自动推进已进入玩家回合，首次指令又命中首轮补算分支。同一行动阶段只运行一次周期伤害，以可恢复的结算标识覆盖双方先手、跳回合和刷新。 [回合结算](../src/modules/engine/combat-turn.ts#L186) |
| 缓存实体跨档覆盖、回档地点清理错误 | **运行确认。** 四类实体用业务 ID 作为裸主键，分支能覆盖父线缓存；地点清理比较了记录 UUID 与地点定义 ID。权威游戏状态由事件与快照重建，当前直接影响是缓存查询、校验辅助和清理。升级为作用域复合键并从事件重建，或先确认无生产读者再退役缓存。 [存储主键](../src/db/schema.ts#L73) · [地点清理](../src/modules/save/timeline-manager.ts#L203) |
| 存档平台兼容、插件值与导入提示 | **运行确认。** 合法的 FNV 手动检查点在 SHA 环境被丢弃，含 Map 的插件导出可被自身校验拒绝，导入结果界面未展示后续告警。按记录算法验证后重签，统一插件值的编码及摘要输入，保留真实告警。 [快照导入](../src/modules/save/save-service.ts#L606) · [插件写入](../src/modules/plugin/plugin-storage.ts#L35) · [导入 UI](../src/views/SaveView.vue#L265) |
| 世界普通任务目标引用失配 | **运行确认。** 需要到达的目标地点可以缺失，世界仍可启动。补齐目标类型及地点、NPC、物品引用校验，针对可选和动态目标提供可读告警。 [世界校验](../src/modules/world/world-validator.ts#L244) |
| 独立 AI 校验器可能误判合法叙事 | **源码确认。** 可见标量与模型给出的值匹配，可促成硬错误；尚缺该证据支撑具体矛盾的确定性判断。把硬拒绝限定在规则可复核的矛盾，其余提示可解释不确定性；用无关正确证据和确定矛盾分别验收。 [校验解析](../src/modules/ai/world-validation-agent.ts#L135) |
| 记忆同批折叠丢来源，融合排序压低纯语义结果 | **运行及源码确认。** 同批两个不同话题缺少目标标记时会只保留后一个。纯语义候选若未进入词法 TopK，多个得分分量置零。相同事实键才覆盖，保留不同来源；候选并集以统一公式评分。 [批内折叠](../src/modules/memory/memory-extractors.ts#L263) · [融合排序](../src/modules/memory/memory-service.ts#L275) |
| 输入预算、存档日志与长历史处理 | **源码与长局运行确认。** Agent 的工具与长上下文缺少统一裁剪策略。日志每次写后全库扫描并在诊断中持久化全文。叙事和日志分页有全量读取，回合结果缓存无界。按复合索引做游标分页、按预算压缩上下文、限制缓存、为日志增量计量并按需保存正文。 [Agent 预算](../src/modules/ai/agent-runtime.ts#L149) · [日志仓库](../src/db/repositories/request-logs-repository.ts#L28) · [日志页](../src/views/JournalView.vue#L16) · [回合缓存](../src/modules/engine/turn-pipeline.ts#L202) |
| 破坏性弹窗焦点与键盘返回 | **浏览器与源码确认。** 首页删除弹窗打开时未移入焦点，Tab 可落到背景，Escape 未关闭；其他手写模态框也需一致行为。统一复用焦点陷阱或语义对话框，默认对焦取消，关闭后回到触发按钮。 [首页弹窗](../src/views/HomeView.vue#L231) · [回档等弹窗](../src/views/SaveView.vue#L431) · [焦点工具](../src/app/composables/useFocusTrap.ts) |
| 桌面 IPC 和 Web 部署安全约束 | **源码/浏览器策略确认。** 主进程部分敏感 IPC 缺发送帧校验，代理只校验输入主机名，导航目录检查是字符串前缀。Web 的 meta CSP 中 `frame-ancestors` 被 Chromium 忽略。应校验可信应用入口、IPC 发送帧、实际连接目标与本地模型授权。Web 防嵌入策略用响应头发布，可信插件明确授权脚本来源或完整性标识。 [桌面代理](../electron/main.ts#L141) · [应用导航](../electron/main.ts#L304) · [Web CSP](../index.html#L20) · [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security) |
| 随机断言、CI 与依赖基线 | **运行确认。** 危险遭遇测试用随机世界/地点数据固定断言 10 次必须触发。应使用固定夹具验证阈值两侧和安全目的地。仓库缺已提交的 CI，Playwright 设置零重试配合首次重试才记录 trace。CI 固定 Node 24 LTS，确保使用当前产物并保留失败 trace；依赖更新优先处置测试链审计问题和 Electron 同大版本补丁，Vite 与桌面构建插件组合升级。 [随机用例](../src/tests/unit/engine/poi-interaction.test.ts#L124) · [抽样](../src/modules/engine/core-action-types.ts#L262) · [Playwright 配置](../playwright.config.ts#L7) · [Node.js 生命周期](https://nodejs.org/en/about/previous-releases) · [Vite 支持版本](https://vite.dev/releases) · [Electron 45.4.1](https://releases.electronjs.org/release/v45.4.1) |

## 真实浏览器长局

在同一 Chromium 运行环境，用灰鸦港新世界通过 `useGameStore().submitAction("rest", {hours:1})` 连续提交 5000 个离线回合。正常执行事件落库、快照策略和本地叙事。每个检查点在新页面打开日志并验证恢复后的回合数、世界时间、事件尾与叙事条目一致。堆用 CDP 收集垃圾后采样，分页测从点击事件表加载下一批到第 100 行可见。新页面负载包含模块与路由从本地 Vite 开发服务加载，属于本机单次测量。

| 回合 | 事件尾 / 叙事条数 | 当前区间提交 P95 | 累计提交 P95 | 日志新页面就绪 | 事件表下一页 | 游戏页 JS 堆 | 恢复调用 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 100 | 508 / 101 | 4.2 ms | 4.2 ms | 309 ms | 41 ms | 12.6 MB | 6.8 ms |
| 1000 | 5043 / 1001 | 11.1 ms | 9.5 ms | 445 ms | 45 ms | 14.2 MB | 44.1 ms |
| 5000 | 25211 / 5001 | 25.7 ms | 20.1 ms | 1097 ms | 63 ms | 20.2 MB | 279.8 ms |

开始前游戏页 JS 堆为 11.1 MB。5000 回合恢复时为 300000 世界分钟、57 份快照。建议分别测量事件扫描、快照增量重放和叙事读取，确定冷加载的主要耗时。该试验记录的是玩家操作提交全路径，路线图中单独的 IndexedDB 写入 P95 仍需分段计时。本轮现有 E2E 的 5000 条合成事件另测得一次批写 300.6 ms、索引全量读取 45.1 ms 与内存过滤 P95 0.10 ms，三者是独立样本。 [生产行动入口](../src/app/stores/game.ts#L578) · [日志页](../src/views/JournalView.vue#L24) · [现有压力样本](../tests/e2e/stress-5000-turns-and-a11y.spec.ts#L34)

## 工程文档与遗留计划

| 资料 | 本轮对照结果 | 建议更新 |
|---|---|---|
| [README](../README.md#L22)、[排障](troubleshooting.md#L19) | 工作台、安装与构建命令仍适用。Node 18 已结束支持。部署说明按根路径与 history 回退描述，仓库缺少静态子路径与深层刷新样例。AI 排障还可区分 Web CORS、桌面进程超时和本地密钥重新加载。 | 统一 Node 24 LTS，给出 Web 根路径/子路径示例、受支持模型端点和真实桌面故障排查。 [路由](../src/app/router.ts#L142) · [Vite 配置](../vite.config.ts#L9) · [Node.js 发布周期](https://nodejs.org/en/about/previous-releases) |
| [架构](architecture.md#L164)、[数据模型](data-model.md#L946) | 事件溯源、DB v5 与存档 v4 对应当前实现。架构的桌面无明文承诺与加密失败回退冲突。数据模型列出的地点、事件、记忆等索引省略了部分当前字段；派生表的裸主键会跨时间线覆盖，建议记录其查询缓存定位与隔离约束。 | 明确事件尾标识、快照来源、派生记录作用域和双算法摘要兼容契约。 [Schema](../src/db/schema.ts#L73) · [加密策略](../src/modules/ai/secure-config.ts#L41) |
| [运行时 Agent](runtime-agents.md#L5)、[插件指南](plugins.md#L38) | Agent 多轮工具与校验流可追踪到生产入口。运行例采用模拟供应商；对照附录更新模板、回退、挑选证据和角色可见范围。插件指南应区分单世界写事务、多个世界的升级发布，以及可信模块和沙箱能力。 | 记录实际出站提示词与工具权限，补插件失败恢复、数据编码和发布来源完整性说明。 |
| [已知限制](known-limitations.md#L147)、[目标台账](backlog.md#L24) | 两份文档对可信插件 E2E 的状态互相矛盾。现有 17 个 spec 中只有外链沙箱运行用例。台账还把持续集成和全局插件升级原子性列为已闭环，当前仓库没有已提交的 CI 工作流，跨世界升级可部分完成。 | 以当前提交或复核日期登记完成证据。把存在生产入口、已有定向验证、完成端到端验收作为独立字段。 [沙箱 E2E](../tests/e2e/plugin-sandbox.spec.ts#L3) · [插件迁移](../src/modules/plugin/plugin-migration.ts#L127) |
| [实施阶段 0–13](implementation-plan.md#L5) | 0–2 的脚手架、持久化和本地引擎有构建与离线集成证据；3–5 的 AI/记忆有模拟测试，真实供应商、纠错回档与长历史预算仍有缺口；6–7 的分支、存档与插件具备主流程，失败与并发问题仍开放；8–9 的核心 UI 有 E2E，持续集成和完整无障碍验收仍待补；10–13 的指引、教程、周任务、任务期限、技能、战斗与战利品有现有用例，跨事务和战斗首次结算见问题台账。 | 保留各阶段当时的交付记录，追加本轮状态和证据链接。 [本地冒险](../src/tests/integration/local-adventure.test.ts#L35) · [新手引导 E2E](../tests/e2e/guidance.spec.ts#L26) · [核心玩法 E2E](../tests/e2e/core-gameplay.spec.ts#L3) |
| [历次审查](review-2026-11-08-deep-audit.md#L30)、[测试台账](testing.md#L56) | 10 月 18、20、26、27、28 日的记录用于追溯分层、插件、期限、回档和玩法演进。11 月 8 日的范围与关闭声明用本报告附录逐项对照。本轮全量存在随机遭遇用例波动，现有命令缺少覆盖率采集。 | 在测试台账记录提交、环境、总数、首跑结果及定向复查，区分通过率、语句覆盖和产品验收。 |

### 玩法路线图的 12 项里程碑

| 计划条目 | 当前证据与状态 |
|---|---|
| M1.1 探索 POI 与遭遇 | 两条生产路径已经接线。POI 写坏共享定义并影响回滚和恢复，遭遇用例随机波动。 [POI 与遭遇测试](../src/tests/unit/engine/poi-interaction.test.ts#L67) |
| M1.2 前后排、架势与战斗 | 有战斗实现、状态和恢复用例。首轮状态伤害重复结算仍开放。 [战斗回合](../src/modules/engine/combat-turn.ts#L186) |
| M1.3 打造、客栈与学费 | 行动注册表有打造与费用入口，生产规则和局部用例已具备。经济守恒需要连同承诺和交易验收。 [行动注册](../src/modules/engine/core-action-types.ts) |
| M1.4 NPC 社交与属性配点 | 有 NPC 意见事件、归约与属性配点动作。独立社交网络和角色页完整操作仍应按生产用例验证。 [NPC 意见归约](../src/modules/engine/reducers/character-reducer.ts#L157) · [属性配点测试](../src/tests/unit/engine/attribute-allocation.test.ts) |
| M2.1 即兴原型与动态任务 | 有提示词和动态任务入口。实际生成品质、任务权限和报酬边界分别验收。 [提议复核](../src/modules/engine/proposal-verifier.ts) · [即兴测试](../src/tests/unit/engine/ai-improvisation.test.ts) |
| M2.2 装备耐久、词缀与天赋树 | 耐久、修理、词缀及分配天赋各有实现或登记。词缀生成工具与高级天赋树缺少明确的生产使用和端到端证据。 [词缀生成](../src/modules/engine/item-affix-generator.ts) · [天赋行动](../src/modules/engine/core-action-types.ts#L166) |
| M2.3 元素连锁与反应式被动 | 有生产战斗入口和专项测试。首轮、跳回合与刷新一并纳入结算回归。 [连锁反应](../src/modules/engine/combat-engine.ts#L287) |
| M2.4 四级提议与预演 | 预演和精确落地有回归。成功回合与叙事的失败边界、独立校验硬错误的证据相关性仍需验证。 [预演入口](../src/modules/engine/turn-pipeline.ts#L172) · [预演回归](../src/tests/unit/engine/prepared-proposals.test.ts) |
| M3.1 开局基因种子 | 有种子实现、序列化字段和单测。作者选择种子、跨平台回放和不同种子长局对照未纳入浏览器验收。 [基因种子](../src/modules/engine/genesis-seed-engine.ts) · [种子测试](../src/tests/unit/engine/genesis-seeding.test.ts) |
| M3.2 临界点级联 | 有宣战与地点变化派生，分支与复杂多回合收敛仍需独立场景验收。 [级联引擎](../src/modules/engine/cascade-engine.ts#L50) |
| M3.3 场外确定性演化 | 已有时间驱动的 NPC 行为。30 游戏日零调用和不同世界配置的资源演化没有在本次建立完整量化验收。 [时间派生](../src/modules/engine/time-engine.ts) |
| M3.4 流言与四层记忆 | 有流言传播、混合检索、冲突检查与独立校验。记忆和纠错数据回档一致性仍有问题，真实模型的冲突拦截率未测量。 [流言传播](../src/modules/engine/rumor-propagation.ts#L63) · [校验器](../src/modules/ai/world-validation-agent.ts#L135) |

[路线图原始承诺](gameplay-update-plan.md#L825)同时包含设计交付、实现要求和性能指标。当前仓库用例可支撑功能覆盖中的具体场景，尚缺少全量覆盖率、真实模型历史冲突拦截率及单独的 IndexedDB 提交 P95 数据。SLA 应逐项写明入口、环境、样本和测量方式。

## 核心场景与测试缺口

| 核心场景 | 现有测试 | 下一条必须补齐的回归 |
|---|---|---|
| 世界创建、编辑、导入以及首次冒险 | [世界持久化](../tests/e2e/world-persistence.spec.ts) · [本地冒险](../src/tests/integration/local-adventure.test.ts) | 同一路由换世界的未保存草稿；创建期间写入失败后成功重试，名册和初始化事件恰好一次。 |
| 行动、战斗、任务、承诺 | [运行时单测](../src/tests/unit/engine/runtime.test.ts) · [主玩法](../tests/e2e/core-gameplay.spec.ts) · [任务期限](../src/tests/integration/quest-deadlines.test.ts) | 共享库存竞争；POI 失败回滚与重放；敌先手状态伤害一次结算；遭遇夹具固定抽样；提交后叙事失败显示正确状态。 |
| AI 运行、提议、流与本地退回 | [运行 Agent E2E](../tests/e2e/runtime-agent.spec.ts) · [提议提交](../src/tests/integration/ai-proposal-landing.test.ts) · [Electron 代理单测](../src/tests/unit/ai/electron-fetch-proxy.test.ts) | 流式首段早于 EOF；普通请求取消；关窗或切局时取消和状态清理；有效和无关证据的硬冲突区别；保护原叙事的重试。 |
| 记忆检索、回档与上下文 | [回档叙事](../src/tests/integration/phase4-rollback-narrative.test.ts) · [记忆管理 E2E](../tests/e2e/memory-management.spec.ts) · [记忆回归](../src/tests/unit/memory/phase4-memory-regression.test.ts) | 迟到的向量和纠错写入；按来源裁剪纠错、摘要与长期反思；切换世界和分支后隔离检索。 |
| 导入导出、分支、快照及多标签 | [导入加固](../src/tests/integration/save-import-hardening.test.ts) · [分支 E2E](../tests/e2e/timeline-play.spec.ts) · [双标签冲突](../tests/e2e/multi-tab-conflict.spec.ts) | 读事件与读头之间提交、回档后的同序号异历史、两个导入同时选择同 ID、旧快照算法、历史版本真实夹具和坏快照分支。 |
| 插件生命周期与信任 | [插件系统](../src/tests/integration/plugin-system.test.ts) · [迁移原子性](../src/tests/integration/plugin-migration-atomicity.test.ts) · [沙箱 E2E](../tests/e2e/plugin-sandbox.spec.ts) | 全世界升级同一提交；授权、数据版本与注册状态原样恢复；可信主页面模式的受控启动与停用；保存值的往返编码。 |
| 响应式、键盘、发布与性能 | [响应式](../tests/e2e/responsive-layout.spec.ts) · [长历史与键盘](../tests/e2e/stress-5000-turns-and-a11y.spec.ts) · [完整配置](../playwright.config.ts) | 每个破坏性弹窗的初始焦点、焦点循环、Esc 和还原；当前构建的强制使用与失败 trace；真实 5000 行动的定期回归；Windows 打包冒烟和跨平台 CI。 |

## 11 月 8 日整改复核

以下编号沿用[历史报告](review-2026-11-08-deep-audit.md#L48)。关闭表示原有指定入口已出现对应修复，状态包含当前证据与剩余范围。

| 领域 | 已核实关闭或有明确改动 | 部分关闭、仍存在或证据不足 |
|---|---|---|
| AI | AI-02 截断围栏处理已接入。AI-03 硬违规可加入反馈。AI-04 主旁白首次检查前置于清洗。AI-06 稳定前缀过滤临时地点。 [输出](../src/modules/ai/output-schema.ts#L189) · [反馈](../src/modules/narrative/quality-feedback.ts#L25) · [主旁白](../src/modules/ai/ai-service.ts#L344) · [前缀](../src/modules/ai/prompts/shared.ts#L112) | AI-01 重试和失败有退款路径，预算检查在缺用量的错误清理之前，组合故障仍需专门断言。AI-05 JSON 提取已剥离思考标签，跨所有流式临时预览和历史日志的覆盖还待补。 [预算结算](../src/modules/ai/agent-runtime.ts#L213) · [向量结算](../src/modules/ai/embedding-service.ts#L79) |
| 引擎 | ENG-01 玩家失衡跳过和后续推进有专项验证。ENG-04 新物品使用事件记录的实例 ID，并有确定性旧值回退。ENG-05 动态任务的重复 ID 和奖励上限已加强。 [战斗](../src/modules/engine/combat-turn.ts#L159) · [物品归约](../src/modules/engine/reducers/inventory-reducer.ts) · [任务提议](../src/modules/engine/proposal-verifier.ts#L417) | ENG-02 只补了收集扣除，NPC 报酬与共享库存问题仍存在。ENG-03 仍对共享的静态 POI 对象写耗尽状态，已复现回滚与重放差异。 |
| 叙事与记忆 | MEM-03 已增加多类常用事件的本地叙述模板。 [本地叙述](../src/modules/narrative/local-narrator.ts) | MEM-01 正序号有过滤，seq=0、旧载荷、按 ID 精读和陈旧记录写回仍有缺口。MEM-02 跨回合的故事更新已有修复，同批无目标条目的折叠还会丢来源。MEM-04 增加了原样台词复述提示，玩家意图与 NPC 行动样本仍不足。MEM-05 纯语义结果仍可能因无词法候选被系统性压低。 [记忆检索](../src/modules/memory/memory-service.ts#L281) · [质量守卫](../src/modules/narrative/narration-guard.ts) |
| 持久化 | SAVE-03 DOM 异常映射已接入。SAVE-04 新快照按真实摘要写标签。SAVE-05 导入从回放重建非活跃线状态。SAVE-06 当前按范围清理日志，旧条数截断已移除。 [事务错误](../src/db/indexed-db.ts#L207) · [快照导入](../src/modules/save/save-service.ts#L606) · [级联删除](../src/modules/save/cascade-delete-service.ts) | SAVE-01 已增加分支异常补偿，仍多次事务发布且能继承错误快照。SAVE-02 增加清理实体，仍有并发共用 ID 与补偿范围之外的失败。 |
| 前端 | UI-01 哨兵与滚动容器会重新注册。UI-02 冒险视图在卸载时执行中止。UI-03 生成视图有路由和页面关闭提示。 [叙事观察器](../src/components/game/NarrativeStream.vue#L70) · [冒险卸载](../src/views/GameView.vue#L406) · [生成守卫](../src/views/WorldGenerationView.vue#L61) | UI-01 的数据库读取仍需改分页。UI-02 的 Electron 非流式跨进程未中止。UI-04 fixed 容器可见性判断已改，首页及多个存档和配置弹窗仍未接入焦点圈。 |
| 插件、世界与桌面 | SEC-01 主机分类包含了报告所列的字面地址归一化。SEC-02 代理显式拒绝重定向。SEC-04 有任务依赖环检测。SEC-05 有出生点拓扑可达性告警。SEC-06 有物品、配方、任务报酬外键校验。 [地址策略](../electron/main.ts#L111) · [重定向策略](../electron/main.ts#L154) · [世界校验](../src/modules/world/world-validator.ts#L193) | SEC-03 从宽泛文件导航收紧为打包目录检查，仍需路径边界和可信 IPC 发送帧检查。SEC-06 普通任务目标引用仍有缺口。网络相关结论限于防御性源码检查。 |
| 文档 | DOC-01 被动特技、属性配点、NPC 日程、配方和元素反应的说明已更新。DOC-02 记录扩展到当前的 142 文件和 17 个 spec。DOC-03 玩法计划改为 RELEASE。 [已知限制](known-limitations.md#L43) · [测试台账](testing.md#L180) · [玩法计划](gameplay-update-plan.md#L1) | DOC-01 仍有插件测试覆盖和桌面行为等口径分歧。DOC-02 需要区分全绿与随机失败、通过率与覆盖率。DOC-03 的“全部里程碑、100% 覆盖”缺少全部入口和量化证据。 |

与上一轮审查相比，本轮重新运行并保留了跨标签、失败导入、分支快照、承诺、叙事提交、桌面和弹窗问题的证据。实际新增的高风险覆盖包括旧快照和记忆复活、半成品初始化、POI 回放分叉、回档后迟到摘要、同视图分支切换和随机测试波动。

## 建议的整改顺序

1. **先建立状态修订和提交边界。** 统一读档、提交、回档、快照和后台记忆任务的来源身份。同步明确导入、分支、新局与插件迁移的发布/暂存规则。验收要求故障后原状态完整，成功结果可刷新续玩，回档后旧状态无法被写回。优先把定向故障场景纳入正常测试入口。
2. **稳定玩家行动与叙事。** 修复 POI、承诺、首轮持续效果与提交结果，再绑定后处理、重试和 UI 路由会话。验收以一次玩家动作只提交一次、跨世界和分支不串、撤销回合不进入出站上下文为准。
3. **修复桌面 AI 与权限边界。** 统一凭据和代理请求生命周期，单独升级 Electron 的安全补丁。打包冒烟纳入冷启动、流式首段、取消、敏感 IPC 来源和受控插件加载，保留 Web 的沙箱及可访问性回归。
4. **收敛长局负载与发布验证。** 先建立复测数据，再落地存储游标分页、日志计量、缓存上限与首屏按需装载。分开测量 IndexedDB 事务、回合全链路、模型和界面。CI 使用稳定 Node 版本与锁文件，在 Windows 与 Web 环境保留构建、回归和失败证据。
5. **收尾历史台账。** 关联实际测试和工作包，按原功能交付、剩余缺口及重新验收日期更新文档。长局和模型质量设定各自的指标和样本，先关闭存档及桌面 P1 再扩充玩法。

## 专项覆盖与取证附录

下表列出独立专项运行的规模。同一测试可同时验证多个领域，统计与全量测试重叠。

| 轮次 | 责任范围 | 本轮取证 |
|---|---|---|
| 第一轮 / 子代理 A | AI 全请求与提示词 | 41 个文件，404 个测试通过；发送与消费清单见附录。 |
| 第一轮 / 子代理 B | 游戏引擎 | 53 个文件，424 个测试通过；另做初始化、结算与重放定向探针。 |
| 第一轮 / 子代理 C | IndexedDB 与存档 | 16 个文件，143 个测试通过；另做多标签交错、失败注入和迁移。 |
| 第二轮 / 子代理 A | 前端状态、视图与组件 | 静态走查 20 个视图、9 个 Store、4 个组合函数、28 个组件；Chromium 验证路由、焦点、重试、已提交失败提示与清空后写回。 |
| 第二轮 / 子代理 B | 插件、世界、其余模块与 Electron | 26 个文件，239 个测试通过；插件迁移与世界启动定向探针。实际桌面构建、密钥与启动由主代理重测。 |
| 第二轮 / 子代理 C | 叙事与记忆 | 20 个文件，143 个测试通过；另做跨局重写、回档纠错、迟到数据和读取视角探针。 |
| 两轮 / 主代理 | 文档、遗留计划、测试、性能和交叉复核 | 全量及复跑、Windows 打包启动、真实 5000 回合、定向探针复核，轮次间将持久化与 UI 结果互相对照。 |

### AI 提示词清单

#### 游戏运行时实际发出的提示词

大多数游戏请求从 `src/app/stores/game-narrative.ts:133-205` 进入 `AiService.generate`，按条件串联附近 NPC、角色对白、事件规划、旁白和独立校验。共用 `agent-runtime.ts:123-289`，然后进 `providers/openai-compatible.ts:58-121,130-189` 的 messages/tools 请求体。只有旁白首轮可能启用 SSE。插件适配器是另一条可替换的出站边界，`plugin-api.ts:197` 按权限注册，`sandbox-bootstrap.js:51` 明确不开放给普通沙箱插件。

| 发送项 | 固定、内联与动态内容 | 消费与副作用 | 当前验证 |
| --- | --- | --- | --- |
| 所有 Agent 的共用 system 前缀 | `agent-prompts.ts:20-60` 拼装五角色指令、建议行动结构、世界作者设定、普通/God 玩家自主权、临时事实约束、私人场所及叙事/对白风格。常量、God 结构化替换、作者备注来自 `prompts/shared.ts:24-48`、`story-direction.ts:15-30`、`narrative/style-controller.ts`。场景行动来自各自 user 段。 | 交给同一 Agent 循环，本地缓存前缀。对话及 NPC 自主不直接注入 story，但角色可以读明确允许的工具结果。 | `agent-tools.test.ts:186` 比较回合及动态地点变更，`god-narrative.test.ts` 覆盖模式约束。可补每个角色的实际出站前缀快照。 |
| 附近 NPC 自主 | `npc-agency.ts:127-176`，可选、每 NPC 单独发。给角色个性、自身知识、关系、本地场景、可见的本轮事件、主动性和简化修复提示。 | `parseNpcAgencyResponse`、发起者匹配、事件许可与规则验证，输出自动或待确认项；一般失败跳过。 | `npc-agency.test.ts`，`agent-tools.test.ts:44-95`。建议加可见事件与计划上限的实际 messages 断言。 |
| NPC 对白 | `ai-service.ts:182-204,230-286`，每个角色独立。给现场基础信息、行动、该角色个性、所知事实、与玩家关系、近期该角色台词及历史交流、对话字数上限。 | `parseDialogueResponse` 后经清洗、角色 ID 和对白守卫；好感度和行动备注作为后续候选，失败可以回退本地对白；onDialogueReady 是临时预览。 | `split-generation.test.ts:33-117,159-222`。建议保留独立角色字段合同，补长历史和同场非目标角色场景。 |
| 交谈行动／世界后果规划 | `ai-service.ts:229,289-310`；读取行动、本轮已提交事件、实际对白和最近历史。固定角色提示带 6 种即兴原型、`reserve_id`、`preview_events`、实例 ID 指引。 | `parseInteractionResponse` 后验证选择、规范化临时实体 ID、提议权限、逐项预演；自动可进入暂存，确认级排队。 | `split-generation.test.ts:99,193,222`、`ai-proposal-landing.test.ts`。建议检查邀请与同意、拒绝和自动资料查证同时出现。 |
| 旁白 | `ai-service.ts:312-403`：对白、采纳/待确认/拒绝的提议、实际事件、近期历史、按事件范围取的较早摘要、叙事方向和长度目标。叙事方向来自 `ai-service.ts:158` 及 `narrative/narrative-director.ts` 实时计算。 | SSE 仅抽取 narration 显示暂态；`parseNarrationResponse` 禁止提议，先做自主权守卫再清理套话，之后检查重复、冲突与质量，必要时重写或降级。 | `ai-service.test.ts:330-409`、`narration-stream.test.ts`、`narration-guard.test.ts`。补网络中途 EOF、不完整 JSON 和重写前取消。 |
| 独立世界事实校验 | `world-validation-agent.ts:167-257`，在规则预演、插件修改、提议或历史断言等情况下触发。固定角色加 `world-validation-skills.ts:2-22` 五项内联系统指令。user 带当前行动、权威草稿、生成结果、提议来源及证据阶段。 | `parseFindings` 核对标量、JSON Pointer、可见性和索引；硬冲突回到原角色或仅旁白重写，之后重新核查。持续硬错丢弃暂存，游戏使用本地旁白。 | `world-validation-agent.test.ts:82-253`、`split-generation.test.ts:229-243`。缺少针对「真实但无关证据」的反例。 |
| 运行工具协议与返回消息 | `agent-runtime.ts:92-94,134-141,262-289` 注入 native 或 JSON 协议。原生通过 tools 字段和 tool 消息，JSON 兼容把工具定义放 system、结果变为 user JSON。 | 本地校验参数与 ID，限制调用次数/批次；受支持错误才切换协议；每步保留日志、计入请求/Token 额度。 | `agent-runtime.test.ts:35-76,102-151`。建议增加工具错误与部分 usage、429 等待与取消组合。 |
| 内联修复与插件动态追加 | `agent-runtime.ts:249-256`：NPC/校验终态格式修正。 `ai-service.ts:205-217,259-265,385-471`：基本玩法三阶段解析提示，叙事质量反馈，按提议来源传送的独立校验反馈。 `game-narrative.ts:151-187`、`narrative-hooks.ts:18,72-90`：before_generate 收敛附加说明，after_generate 给插件变更旁白后的复核；内置示例提示在 `plugin/builtin/example-rule-pack.ts:135`。 | 作为新 user 消息或任务 user data，重发保留工具证据；角色视角阶段不接收全局纠错原文。插件修改后再次运行守卫。获得批准的提议仍由宿主提交。 | `agent-runtime.test.ts:143`、`split-generation.test.ts:198-243`、现有插件测试。补逐类重写前后实际消息、预览刷新与不重复提交。 |

##### 工具合同及隐藏的额外请求

`agent-tools.ts:75-85` 列出 9 个名字和描述，原生及 JSON 模式均会向模型提供。 `agent-tools.ts:129-184` 根据角色授权数据，132–150 读取知识，模型自身获得的 NPC 事实不能替代本地判断； `192-269` 执行并序列化结果。

- `search_memories`、`read_memories`、`read_events` 分别检索、按 ID 分段读记忆、按 ID 查事件。检索在打开向量选项时可能调用额外 embeddings，预算和取消沿工具透传；关闭后是本地关键词。事件按时间线与 seq 限定。精读 memory 只经 active/范围/角色检查，建议与关键词/向量路径共用 seq 边界，并测试回档到起点及旧导入数据。
- `search_entities`、`read_entity` 返回匹配实体和实例/定义区别，可按 JSON Pointer 精读。 `read_world` 返回规则、情节、路线或结构化世界设置，角色限制显式执行；`event_schema` 展示已注册事件的载荷 Schema/权限。
- `reserve_id`、`preview_events` 只有规划 Agent 拥有，前者分配本轮本地 ID，后者隔离规则预演并返回接受、待确认、拒绝和预测场景。两者均不写入权威世界。独立校验对工具结果另行授权路径。
- 当前测试覆盖同名实体、NPC 可见性、词法/向量共享预算、隐藏工具和隔离预演。建议增加通用工具注册清单快照、每角色本地授权矩阵、工具返回前后状态哈希及跨标签页、回档、导入场景。

#### 世界生成的十条发出路径

`src/modules/ai/world-gen-service.ts:531-617` 拼 system/user、按 worldGen 模型发非流式、解析 JSON、记录诊断，再由各阶段规范化。表中行号均指该文件。快捷入口 `WorldGenerationView.vue:100-136` 会带八阶段配置和取消信号，生成结果进草稿，保存要单独操作。世界编辑器另有补全、地点、NPC、队友入口 `WorldEditorView.vue:98,150,179,204`。

| 提示词与发送 | 主要输入，消费与副作用 | 现有验证 |
| --- | --- | --- |
| 世界骨架 `buildWorldPrompt:732` → `generateWorldSkeleton:1083` | 作者简述，规范世界风格、世界观、开场、剧情、玩家属性与刻度；`normalizeWorldSkeleton:854`，生成草稿 patch。 | `world-gen.test.ts:367,386,523` |
| 地点 `buildLocationPrompt:228` → `generateLocations:622` | 世界简介、已知地点、数量和示例拓扑；`normalizeGeneratedLocations:308`，过滤断链、循环、无开局根、重名或非法 ID。 | `world-gen.test.ts:77-227` |
| NPC `buildNpcPrompt:258` → `generateNpcs:663` | 世界、地点、名册/阵营、个性、关系、队友标记与引用；`normalizeGeneratedNpcs:413`。 | `world-gen.test.ts:248-295` |
| 初始队友 `buildCompanionPrompt:639` → `generateCompanions:683` | 复用 NPC 模板再加全员入队、性格、同行动机和初始关系。共用 NPC 规范化并补齐入队标记。 | `world-gen.test.ts:327-342` 捕获实际请求 |
| 任务 `buildQuestPrompt:911` → `generateQuests:1101` | 世界、地点及角色引用，任务结构、阶段、目标和奖励；`normalizeGeneratedQuests:958` 校验类型、目标、条件和奖励。 | `world-gen.test.ts:425-460` |
| 物品 `buildItemPrompt:1120` → `generateItems:1240` | 已有属性、类型/稀有度/槽位，规范生成定义；`normalizeGeneratedItems:1152` 限制装备和加成。 | `world-gen.test.ts:693-732` |
| 技能 `buildSkillPrompt:1259` → `generateSkills:1380` | 允许目标、消耗、冷却、效果和初始学习条件；`normalizeGeneratedSkills:1286`。 | `world-gen.test.ts:760,838` |
| 结局 `buildEndingPrompt:1399` → `generateEndings:1490` | 世界当前剧情和受支持条件，规范结局和触发规则；`normalizeGeneratedEndings:1426`。 | `world-gen.test.ts:794,838` |
| 周常池 `buildWeeklyQuestPrompt:1507` → `generateWeeklyQuests:1626` | 已有怪物、地点及物品参考，周常模板、目标、奖励；`normalizeGeneratedWeeklyQuests:1536`。 | `world-gen.test.ts:815,838` |
| 补全作者世界 `completeWorldLore:1913-1923` | 重用骨架提示，内联补全要求、作者已填世界摘要、可选文字；`mergeWorldCompletion:1884` 保留已有字段并补缺，返回编辑器草稿。 | 已追踪生产入口；应补实际 messages 与作者字段保留的组合检验。 |

`generateWorldFromBrief:1681-1844` 顺序安排骨架→地点→NPC→可选物品→任务→可选技能→可选结局→可选周常。各阶段结果可作为后续 prompt 数据。四次和全八次都有离线模拟。供应商传输重试由 `managedChat` 执行，但世界等非 Agent 主要只写最终尝试的一条记录，日志数不等同于物理发出次数。建议记每次尝试与已报告的 Token。

#### 非 Agent、局外与本机提示词

| 入口 | 提示词/数据、消费与副作用 | 当前验证 |
| --- | --- | --- |
| 交易协商 | `trade-service.ts:115-194,452-519` 的双消息包括 NPC 角色、关系、交易双方与请求、库存、金额和本地规则。JSON 后走 `normalizeTradeDeal:200`，客户端显示候选；成交另经 `app/stores/game-trade.ts` 与规则引擎。 | 静态追踪。验收模拟完整/拒绝交易、被本地裁减、循环退避和金额变化后重新校验。 |
| 可选 AI 摘要 | `summary-service.ts:14-106` 将有限同线事件作为 user JSON，system 约束摘要为检索辅助。响应写入摘要内容；`memory-service.ts:355` 失败回退本地抽取，事实另存。 | `ai-summary.test.ts` 与记忆测试。建议同一批源事件及回档并发验收。 |
| 定期或手动记忆管理 | `memory/ai-memory-manager.ts:61,94-181` 对每批发结构化记忆、可核实事件及叙事冲突、长期反思规则和当前纠错；`184-254` 验证响应可修改重要性、标签及满足资格的来源，S 级、原文等不可随意改写，再更新持久化。入口 `app/stores/game.ts:492-528` / `views/MemoryView.vue:284`。 | `ai-memory-manager.test.ts`。建议覆盖多批次峰值、背景取消与当前时间线切换。 |
| 错误后的模型反思 | `memory/error-correction-service.ts:53-125` system 让模型产出短规则，user 给去重后的问题、证据和当前世界法则/规则/时间；使用 memory 任务。 `127-149` 将输出放在世界记忆配置，读取时按时间线隔离；失败按 `194-227` 退短期技巧。游戏运行、记忆抽取/维护和手动管理均能触发。 | `error-correction-budget.test.ts` 覆盖预算/孤儿。建议补回档和来自未完成任务的规则来源、全局与单场景区分。 |
| 向量请求及诊断伪 prompt | `embedding-service.ts:34-110` 向 /embeddings 发 model/input 文本，校验数量、维度、有限数。 `54` 的角色消息只在诊断。 `memory-service.ts:265` 查询向量，`memory-embedding-batch.ts:40` 写回记忆向量。 | `embedding-service.test.ts`、`ai-embeddings.test.ts`、`memory-embedding-batch.test.ts`。建议测试按响应 index 归位和部分用量。 |
| 测试连接 | `app/stores/ai-config.ts:205-237` 单 user ping、16 token、非流式。仅检查有内容，UI 文案已明确覆盖边界。 | `ai-config-store.test.ts`。需打包桌面取消和凭据恢复。 |
| 本地剧情提示词导出 | `god/god-export.ts:19-52` 生成面向外部模型的文本，包含当前存档、长期记忆、历史摘要和最近 20 条剧情；去向量、无插件数据，由组件复制或下载，不在项目内发出。 | `god-mode-export.test.ts`。可补仍争议记忆标注和超大局资源上限。 |
| 旧提示词与本地无模型素材 | `prompts/combined-prompt.ts:95`、`dialogue-prompt.ts:183`、`narration-prompt.ts:87`、`interaction-prompt.ts:38`、`context-builder.ts:96` 独立模板已无生产发送入口。`prompt-builder.ts:18-21` 仍有复用出口；`shared.ts` 的自主权/风格/长度等仍参与活动调用；`context-builder.ts` 的摘要及估算仍在生产，勿整文件删除。 `local-narrator` 与插件本地回退文案不出站。 | 静态引用图及 `context-builder.test.ts`。建议逐步迁移旧 builder 单测到实际 Agent 捕获，再决定是否删除兼容出口。 |

### 游戏引擎入口

| 场景 | 调用与事实边界 | 覆盖证据 |
| --- | --- | --- |
| 创建、加载、编辑已有世界 | `ensureGame` → `load / startNewGame`，生成主线、玩家、名册 NPC 与队友。载入从有效快照和增量事件恢复，否则由完整日志重放。世界编辑通过串行的 `updateWorldDefinition` 保护已有引用。 | 本地冒险、世界名册、开局种子与事件完整性，另测首个 NPC 写失败。 [游戏 store](../src/app/stores/game.ts#L426) · [引擎初始化](../src/modules/engine/turn-pipeline.ts#L338) · [世界更新](../src/modules/engine/turn-pipeline.ts#L228) |
| 探索、对话、移动、兴趣点 | `submitAction` → `GameRuntime.submit`。行动注册与 Schema 验证后产生事实，行动者及目标可达性由引擎检查。自由意图记录 `PLAYER_INTENT_DECLARED`，实际改变由后续提议判定。 | 行动门禁、移动条件、私密场景入口规则、POI 本地重复交互与存储故障探针。 [行动验证](../src/modules/engine/action-validator.ts#L20) · [核心行动清单](../src/modules/engine/core-action-types.ts#L91) · [自由行动](../src/modules/engine/freeform-action.ts#L20) |
| 物品、装备、战利品、技能和成长 | 物品和装备行动生成 `ITEM_*`，技能由技能归约器维护资源、冷却、状态，零耗时的战利品领取使用严格的系统事务。 | 背包、耐久与词缀、打造经济、初始技能、战利品、属性分配与技能测试。 [技能归约](../src/modules/engine/skill-events.ts#L73) · [战利品入口](../src/modules/engine/turn-pipeline.ts#L849) · [物品归约](../src/modules/engine/reducers/inventory-reducer.ts#L48) |
| 任务、周任务、承诺与结局 | 已归约的草稿驱动任务期限、目标、自动周任务、承诺、结局和世界时间派生。每轮派生批次与原始动作共用事件序号，期限有独立的预处理和复核。 | 常规与动态任务、期限冻结与过期、周任务、结局、承诺与共享物品争用。 [派生入口](../src/modules/engine/turn-pipeline.ts#L1142) · [期限结算](../src/modules/engine/turn-pipeline.ts#L785) · [承诺推导](../src/modules/engine/promise-engine.ts#L26) |
| 交易与队伍 | 直接交易走库存与余额判断，协商走私有草稿复核与批次提交，招募和转移均形成权威事件。 | 双向金币、物品所有权、队伍、协商条款与条件承诺，另测共享目标，并检查奖励资金边界。 [协商交易](../src/modules/engine/negotiated-trade.ts#L11) · [交易入口](../src/app/stores/game-trade.ts#L70) |
| 回合制战斗 | `startCombat / combatAct`，自动推进到玩家，按指令序号查重并提交检查点。战斗规划先在草稿中推演，提交后推进会话。 | 先手、模式、击倒与恢复、AP、退出权限、同屏同指令并发、刷新后复用指令、写失败的随机状态回退。另测持续状态在首轮重复。 [开战](../src/modules/engine/turn-pipeline.ts#L469) · [战斗指令](../src/modules/engine/turn-pipeline.ts#L565) · [战斗恢复集成测试](../src/tests/integration/combat-persistence.test.ts#L164) |
| AI 或导演提议、事件归约和提交 | `prepareProposals / submitProposals`，审查权限与期望序号，按入口采用严格或逐条容错。事件分发到技能、战利品、任务、物品、角色、战斗、世界和插件归约器，事务原子写入事件、实体和状态头。 | 已准备提议过期、受限事件、事件链、状态头合并、实体删除和奖励引用重放。 [预演](../src/modules/engine/turn-pipeline.ts#L172) · [提议提交](../src/modules/engine/turn-pipeline.ts#L912) · [事件归约分发](../src/modules/engine/game-state.ts#L285) · [事务](../src/modules/engine/transaction-engine.ts#L60) |

### 存档迁移与现有保护

| 范围 | 验证结论 |
| --- | --- |
| 同名 IndexedDB v0–5 | v0 直接建 v5 并写空迁移轨迹；v1→v2 登记身份索引；v2→v3 创建 AI 提议仓库；v3→v4 添加插件世界索引并保留旧全局记录；v4→v5 移除旧 relationships 仓库；v5 重开保持记录。所有入口已探针验证。v3/v4 使用 Git 中 69916d0、10e7e7e 的历史 schema，v1/v2 用当前迁移声明构造，不能代替真实发行数据库。更名前的 lappland 使用不同库名，69916d0 明确未接迁移。需要支持此类用户时应提供备份导入或一次性迁移入口。[库名](../src/db/schema.ts#L8) · [既有迁移](../src/db/migrations.ts#L16) |
| 存档 v0–4 | 已验证缺版本标记、旧版裸摘要、 v1 普通插件键、v2/v3 版本化命名空间、v4 当前格式与高版本拒绝，所有兼容版本均实际导入并加载玩家。v2→v3 仅提升格式，旧快照保持原文，缺省值由运行时处理。v3→v4 保留旧文件单时间线范围，导入省略无数据的其他时间线。样本是按各版本声明构建的合成存档。仓库没有可识别的发行版存档样本，本轮未取得用户实际旧档。[存档迁移](../src/modules/save/save-format.ts#L33) · [校验入口](../src/modules/save/save-validator.ts#L44) · [旧版时间线筛选](../src/modules/save/save-service.ts#L558) |
| 导出与回档 | v4 导出在单一只读事务采集世界、全部时间线、事件与关联数据。回档已对状态头及全事件 ID 序列做事务内冲突核对，现有回归通过。回档通过异步写入的派生数据、修复前的快照删除和级联清理仍有一致性边界，应将关键生命周期收敛到统一修订机制。[导出事务](../src/modules/save/save-service.ts#L205) · [回档事务](../src/modules/save/timeline-manager.ts#L145) · [修复顺序](../src/modules/save/integrity-service.ts#L240) |
| IndexedDB 连接、维护和回归 | 浏览器连接升级阻塞与重试、快照配额告警与裁剪、保护手动快照、回档失败保持数据、导入分块和收尾失败的回滚由现有专题用例覆盖且本轮通过。可增加 Chromium 中关页、进程终止和阻塞解锁后重开，确认暂存清理及用户提示。 [连接](../src/db/indexed-db.ts#L63) · [保留及维护](../src/modules/save/maintenance-service.ts#L121) |

### 前端视图、状态与组件

以下名称位于 `src/views`，共 20 个文件，编辑器和记忆各复用两条路由。

| 视图 | 本轮核对的入口和缺口 |
| --- | --- |
| HomeView | 模板、创建、导入、复制、导出与世界卡片（70、124、196）。删除对话框在 Chromium 验证，基础导入导出有 E2E。补操作进行中锁定和返回焦点。 |
| WorldEditorView | 15 个功能分区、脏数据和 beforeunload（44、63、226、263、320），包括同页世界切换和真实保存命中。补离开和有延迟的生成/配置加载。 |
| WorldGenerationView | 配置探测、并发拦截、Abort、草稿和保存（68、82、100、131）。现有 E2E 验明独立入口；各类用户取消的 UI 效果未由本轮单独测量。 |
| GameView | scope 监听、引擎提交、交易候选失效、移动布局、键盘快捷和卸载（74、86、113、161、385、406、538）。Chromium 验证 Store 提交与叙事重试，完整 gameplay E2E 作为共享基线。 |
| CombatView | mount 选 scope，敌人目标更新、按键页签和返回冒险（28、35、44）。补同组件切分支和结束后回焦。 |
| CharacterView | mount 初始化、属性/装备/技能/状态、卸下装备（15、17、26、58、108）。同页主线→分支已在 Chromium 验证。 |
| InventoryView | scope、枚举可用物品与使用/装备/卸下、列表语义（15、17、32、56、87）。现有 E2E 的可访问性只查部分标记；补分支正确和按下失败后的反馈。 |
| QuestView | scope、任务分组/接受、承诺、阶段、目标链接（53、55、80、137、160）。补同组件切分支、任务动作已提交但叙事附属失败。 |
| MapView | scope、按 Store 发起移动、地图位置和连接表（15、21、57、86）。补同组件快速切世界、移动必须用 URL 对应世界。 |
| RelationshipsView | mount scope、好感/关系和阵营只读表（12、14、40、66）。补相同 URL 模式改 query 的刷新。 |
| JournalView | 视图加载、worldId 与 revision 监听、分页和两标签（16、24、31、42）。缺 timeline query、非分页读量与并发回包控制。 |
| GodModeView | mount scope 后展示 GodModePanel（13、19）。补直接链接跨分支、加载过期、草稿不写错世界。 |
| MemoryView | world/timeline选择、单例索引、AI 整理、日志、编辑修复记录（123、153、246、262、276）。补快速切换、手工选择和路由同步、迟到回包和日志按当前时间线筛选。 |
| SaveView | 世界/时间线选择、刷新快照、回档、备份、修复和导入（56、74、198、230、431）。基本分支 E2E 有覆盖；补多弹窗焦点、快速换世界后的结果隔离和提交失败。 |
| SettingsView | 本地存储与清空、主题、AI 导航和桌面能力（34、51、99、112、134）。清空与活跃运行时失效是缺口；桌面原生本地模型说明与当前代理禁止回环不一致。 |
| AiSettingsView | 草稿离开、密钥生命周期、模型任务覆盖、连接测试及删除（62、75、173、188、199、403）。本轮静态复核窗口；补键盘删除与首次保存、重启直用已加密密钥。 |
| StorageManagementView | 总量、日志筛选分页、压缩导出、选中删除、详情（74、113、132、159、186、220）。共享 E2E 覆盖基本操作，缺容量边界读量和取消。 |
| PluginView | 安装、可信模式、权限与旧数据，原生处理焦点及 Escape（34、46、98、130、172、374）。补执行中取消、触发元素失效时焦点和跨世界面板。 |
| DebugView | 以选定世界只读浏览，`loadVersion` 防迟到回包；事件、日志、网络、状态和检索（56、89、103、180、247、275）。补按标签懒读、状态刷新和真实长局持有量。 |
| PlaceholderView | 兜底页（15）与路由标题；补 Web 和打包桌面深链接、hash 模式跳到主要内容的回归。 |

#### Store、组合函数与组件覆盖

- Store 共 9 个。 `game` 持有全局运行时和 scope、提交、载入、重置。 `game-narrative` 管预览与重写。 `game-proposals` 管待确认及采用，按宿主时序验收。 `game-combat` 管战斗切换与叙事前后的结果。 `game-trade` 区分候选与接受。 `ai-config` 管设置、密钥及试连。 `world` 管草稿持久化、导入及删除。 `settings` 管主题和偏好。 `tutorial` 管按世界偏好及事件推进。关键入口分别在 `src/app/stores/game.ts:426,578,651`、`game-narrative.ts:72,381`、`game-proposals.ts`、`game-combat.ts`、`game-trade.ts`、`ai-config.ts:134,205`、`world.ts:35,65`、`settings.ts:39`、`tutorial.ts`。
- 组合函数共 4 个。 `useFocusTrap` 为快捷键帮助提供焦点循环及恢复，尚未被三类管理弹窗统一复用。 `useGameShortcuts` 在 window 接管数字键和 Ctrl/Cmd+Enter，建议验证输入法、select、可编辑文本和模态打开时的键盘优先级。 `useGoalGuidance` 从当前 Store 派生引导。 `useToast` 提供共享反馈，迟到回包出现的 Toast 应受作用域检查。另查 `AppShell` 路由容器与移动导航、`navigation.ts` 及 `timeline-route.ts` 的链接参数约定。
- 基础 3 组件为 `PageHeader`、`SurfaceCard`、`ToastHost`。冒险 6 组件为 `GodModePanel`、`KeyboardHelpModal`、`LootPanel`、`NarrativeStream`、`SkillPanel`、`TokenUsagePanel`，重点查入口与作用域、焦点、历史窗、统计记录展开和提交禁用。引导 4 组件为 `CurrentGoalCard`、`RecommendedActions`、`TopbarGoalChip`、`TutorialCard`，重点查状态与事件之后的刷新。插件 1 组件 `PluginPanelHost` 用于宿主扩展渲染，重点查世界切换后显示的面板归属。
- 世界编辑 14 组件为 `WorldAttributesSection`、`WorldBasicSection`、`WorldCombatRulesSection`、`WorldEndingsSection`、`WorldFactionsSection`、`WorldItemsSection`、`WorldLocationsSection`、`WorldLoreSection`、`WorldNarrativeSection`、`WorldNpcsSection`、`WorldQuestsSection`、`WorldSkillsSection`、`WorldStorySection`、`WorldWeeklyQuestsSection`。这些子表单共用父级 draft，需随路由和请求一起隔离。表单结构审阅覆盖范围内现有控件标签、图标删除、字段及关联引用；SFC 的逐分区完整交互未单独做浏览器自动化。现有 `world-skills-editor.test.ts` 有技能字段专项。

### 插件、世界、其余模块与 Electron

| 区域 | 入口与核对点 | 实际验证 |
| --- | --- | --- |
| 插件内置与生命周期 | 清单、依赖版本、安装、停用、卸载、扩展释放、错误隔离、重启恢复，Alchemy 样例规则与 UI。 | 插件清单、门面、生命周期和防护测试通过。 [管理器](../src/modules/plugin/plugin-manager.ts#L175) · [插件权限门面](../src/modules/plugin/plugin-api.ts#L76) |
| 外链沙箱与可信模式 | 默认 iframe 的不透明源与 MessageChannel，注册白名单、能力门面、消息检查、体积和超时。可信主页面以来源和版本确认，代码执行在主页面，权限门面不能限制主页面原生能力。 | 静态复核边界，插件接口和沙箱防护测试通过。打包后的远端 ESM 按独立平台现状处理。 [沙箱启动](../src/modules/plugin/sandbox-host.ts#L104) · [消息边界](../src/modules/plugin/sandbox-host.ts#L224) · [可信模式](../src/modules/plugin/plugin-manager.ts#L143) |
| 插件数据、升级与存档 | 按插件和世界存储、旧命名空间迁移、升级数据和存档的 included / excluded / redacted 策略。 | 数据迁移事务、正常升级、脱敏和导入导出专项通过。另对管理器升级失败、刷新、重试做故障探针。 [插件持久化](../src/modules/plugin/plugin-storage.ts#L28) · [数据迁移](../src/modules/plugin/plugin-migration.ts#L93) · [导出策略](../src/modules/save/save-service.ts#L65) |
| 世界、生成与编辑 | 模板、常规/批量导入序列化、字段验证、启动门禁、候选草稿、取消、脏状态离开保护、作者初始技能与同伴。 | 模板与世界导入、编辑器技能与生成预览、模型建世界和验证代理测试通过，另测普通任务目标外键遗漏。 [创建/编辑校验](../src/views/WorldEditorView.vue#L223) · [世界生成](../src/views/WorldGenerationView.vue#L100) · [世界验证](../src/modules/world/world-validator.ts#L59) |
| God、关系、经济与指引 | God 导演操作形成事件、关闭门禁、剧情/普通存档导出。关系与好感落地、经济估价、目标选择、路径推荐、教程。 | God 四组集成、好感落地、估价、目标指引及教程用例通过。 [God 导演入口](../src/modules/god/god-director.ts#L22) · [关系与贸易](../src/modules/economy/pricing.ts) · [目标推荐](../src/modules/guidance/action-suggester.ts#L547) |
| 调试与 Electron | 诊断信息显示、请求与响应截断和脱敏。浏览器 fetch、主进程代理、preload 门面、CSP 与导航。 | 调试脱敏和渲染桥 mock 测试通过。主进程实际流时序、取消和发送者检查来自静态复核。 [网络调试](../src/modules/debug/network-debug.ts#L40) · [渲染代理](../src/modules/ai/electron-fetch-proxy.ts#L34) · [preload 门面](../electron/preload.ts#L64) |

### 叙事与记忆补充边界

- **抽取与索引。** 内置抽取记录来源事件、序号及发生时间，插件抽取异常隔离。O(N) 全量读取和逐条 put 使长局提交成本随历史增长，部分写失败会留下新旧版本同时有效，且下一次抽取采用随机 ID。给抽取使用稳定事件身份、按事实键读取、批量事务提交，并基于 5,000 回合独立测耗时和写入次数。倒排索引已批量加载，`MemoryIndex` 的候选集合仍扫描全部活跃 S 级项，可留作测量后优化。 [抽取记录](../src/modules/memory/memory-extractors.ts#L11) · [抽取持久化](../src/modules/memory/memory-service.ts#L120) · [索引](../src/modules/memory/memory-index.ts#L131)
- **恢复与视角。** 记忆检查按当前事件 ID 报告缺失，AI 整理仅接收同线且唯一匹配的补全候选，并用事务合并最新生命周期。向量补算的读取和写入仍分开。反思文本去重在世界范围内，而读取按时间线，一个分支能阻止另一时间线保存自己独立产生的相同规则。将反思去重限定来源范围，明确旧无来源规则处理策略，验收长短纠错、向量和诊断上的恢复一致性。 [记忆一致性](../src/modules/memory/consistency-checker.ts#L155) · [AI 整理](../src/modules/memory/ai-memory-manager.ts#L77) · [字段合并](../src/db/repositories/memories-repository.ts#L29) · [向量写入](../src/modules/memory/memory-embedding-batch.ts#L52) · [反思去重](../src/modules/memory/error-correction-service.ts#L134)
- **摘要。** 默认抽取式、可选 AI 并分批，同范围 ID 复用，本地保留关键来源。AI 正文仅检查格式和长度，回落校验只核验原先本地提取的事件引用，所以不能确认模型正文忠于来源。它已标注为非权威检索材料，仍同步进入下一次模型上下文。建议让摘要段落附事件引用并校验，无法验证时使用本地抽取，明确摘要窗口与可用事件修订。最后一步写入前同时绑定世界/时间线，避免跨 await 读取不同会话的可变 ref。 [摘要输出校验](../src/modules/ai/summary-service.ts#L69) · [本地摘要校验](../src/modules/memory/summarizer.ts#L113) · [调度](../src/app/stores/game.ts#L353)
- **流式与回退。** 旁白按 JSON 字段解码增量，分包转义用例通过。后台完整解析再做结构和世界校验，失败可退本地旁白和对白；停止通过 AbortController 传递。世界校验触发重写会清空预览，阶段内 Schema/质量复试却没有同一路回调。生成、完成和操作取消需要按会话与尝试 ID 管理，避免切换后预览或回调跨场景；验收切换与取消、首选模型报错、分包转义与截断、首轮被拒重写、回退及后续回合。 [预览解码](../src/modules/narrative/narration-stream.ts#L118) · [流式传递](../src/modules/ai/agent-runtime.ts#L177) · [阶段复试](../src/modules/ai/ai-service.ts#L201) · [取消回退](../src/app/stores/game-narrative.ts#L307)
