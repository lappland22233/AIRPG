---
name: lappland-engine-full
overview: 在空工作区中从零开发 lappland Engine：可自定义世界观的 AI 长篇文字冒险引擎（纯静态 Vue3+TS 前端）。完整计划覆盖阶段 0（工程检查与架构文档）至阶段 8（综合测试与交付）全部 9 个阶段，并在引擎核心架构中新增"自定义插件支持"：插件 manifest/生命周期/权限模型/扩展点（规则、行动、事件、叙事、记忆、AI 适配器、UI 面板、世界模板）/插件管理器与 UI/内置示例插件/错误隔离与版本兼容，作为与引擎其余模块解耦的一等公民子系统。阶段 1 完成后即可在无 AI 情况下创建世界、保存、关闭浏览器并恢复数据。
---

## 产品概述

lappland Engine 是纯静态部署的单人 AI 长篇文字冒险引擎。玩家可自定义世界观、规则、角色、地点、势力、任务、物品与叙事风格；确定性规则引擎权威管理游戏事实，AI 只负责叙事演绎与事件建议；四层记忆、上下文预算、快照与时间线分支保证数百至数千回合的连续性；更换模型、清空对话、关闭浏览器后均可从本地权威状态恢复连贯冒险。引擎另支持自定义插件，在不修改核心代码的前提下扩展规则、行动、事件、叙事、记忆、AI 适配、UI 与世界模板。

## 核心功能

- 世界创建器：模板/自由双入口，可视化表单、验证、默认值、导入导出
- 角色成长：可扩展属性定义，基础/装备/临时/最终属性分离计算
- 任务系统：完整状态机、多阶段、前置、互斥、隐藏、失败与奖励结算
- NPC 与关系：性格动机、多维关系、知识可达性约束、承诺追踪
- 时间与探索：世界时间、昼夜天气、地点连接、旅行成本、定时事件
- 背包与经济：全字段物品管理，交易原子性
- 回合制战斗：命中/暴击/护甲/状态异常，可复现随机源与种子记录
- 四层长期记忆与按需检索、上下文预算管理
- AI 服务：多供应商适配、结构化输出、四级事件权限、请求管理与错误恢复
- 叙事导演、重复检测、质量评分与有限重试
- 存档：多槽位、自动/手动、快照、回档分支、JSON 导入导出、完整性校验
- 自定义插件：manifest、生命周期、权限模型、扩展点、管理器、内置示例
- 调试面板与响应式 RPG 工作台界面

## 技术栈

- 前端：Vue 3.5 + TypeScript strict + Vite 6 + Pinia + Vue Router 4
- 持久化：IndexedDB（自研轻量封装 + Repository 层），Web Crypto API（UUID/摘要/完整性校验）
- 测试：Vitest（单元/规则引擎/记忆/缓存/插件）+ Playwright（E2E）
- 样式：CSS Variables 主题系统（暗色默认 + 浅色），无大型 UI 依赖，组件自建
- 其他：Web Worker（索引/摘要/大文件校验）、原生 fetch + ReadableStream（流式 SSE 解析）

## 实现方案

采用分层架构：UI 组件 → Pinia stores → 领域服务模块（engine/ai/memory/narrative/save/plugins）→ Repository（IndexedDB）。UI 与 AI 服务均不得直接写库；所有状态变更走统一事务管道。引擎内核（规则/事件/记忆）不依赖 Vue，可独立单测。插件子系统作为横切一等公民：核心在各扩展点调用 PluginRegistry，插件经 PluginApi 门面受权限约束访问能力，异常隔离。

核心回合管道（确定性优先）：`玩家/AI 行动 → GameAction 结构校验 → 权限/前置校验 → 规则引擎结算 → 事务提交（状态+事件原子写入）→ 记忆索引更新 → 上下文构建 → AI 叙事生成 → 输出校验/重复检测 → 展示`。AI 提议事件必须经此管道才能改变事实；重试只重跑叙事草稿，不重复提交状态（actionId 幂等）。

```mermaid
flowchart LR
  UI[Vue UI / Pinia] --> AM[ActionManager]
  AM --> VAL[结构+权限+前置校验]
  VAL --> RE[RulesEngine 规则结算]
  RE --> TX[TransactionEngine 原子提交]
  TX --> ES[(EventStore 事件日志)]
  TX --> GS[(GameState 权威状态)]
  ES --> MI[MemoryIndex 记忆索引]
  MI --> CB[ContextBuilder 上下文预算]
  CB --> AIS[AIService 供应商适配器]
  AIS --> OV[OutputValidator 事件权限]
  OV --> RE
  AIS --> ND[NarrativeDirector 重复检测/重试]
  ND --> UI
  PR[PluginRegistry 扩展点] -. hooks .-> VAL
  PR -. hooks .-> RE
  PR -. hooks .-> CB
  PR -. hooks .-> ND
```

## 实现要点

- 性能：事件增量追加 + 索引（worldId/timelineId/seq/type/actor）；列表分页与虚拟滚动；每 25 回合快照；检索目标 P95