---
name: full-project-review
overview: 对 lappland Engine 项目做一次全量审查：实际运行 typecheck / vitest / build / Playwright E2E，并围绕「文档宣称 vs 实际实现、代码质量与架构一致性、缺陷与边界、安全与隐私、性能与依赖、AI 调用时机/提示词/token 消耗」六个维度逐一核验，最终在 docs/ 下产出一份带分级、证据（file:line）与修复建议的独立审查报告。本轮只报告、不修改任何源码。
todos:
  - id: run-checks
    content: 实跑 typecheck、vitest、build 与 Playwright E2E，日志重定向归档并记录退出码
    status: completed
  - id: claims-audit
    content: 核对 README 与 docs 全部可验证声明，产出「宣称 vs 实际」对照表
    status: completed
    dependencies:
      - run-checks
  - id: code-quality-arch
    content: 用 [subagent:code-explorer] 和 [skill:lsp-code-analysis] 复核分层依赖、类型安全、错误处理与重复代码
    status: completed
  - id: defects-security
    content: 排查引擎/存档/AI 校验链路缺陷与安全隐私，并用 [skill:Web Design Guidelines] 核查 UI 层合规
    status: completed
  - id: ai-token-analysis
    content: 梳理 AI 调用时机与提示词结构，产出 token 消耗估算表（实测与推算分离）
    status: completed
  - id: perf-deps
    content: 核验性能用例实测数据、构建产物体积、依赖版本与复杂度热点
    status: completed
    dependencies:
      - run-checks
  - id: write-report
    content: 写入 docs/review-2026-10-18.md（分级+证据+建议），清理临时日志并用 [skill:Self-Improving Agent] 沉淀坑点
    status: completed
    dependencies:
      - claims-audit
      - code-quality-arch
      - defects-security
      - ai-token-analysis
      - perf-deps
---

## 用户需求

- 对 `c:/项目/AI-RPG游戏框架`（lappland Engine：Vue 3 + TypeScript 的纯静态 AI 长篇文字冒险引擎）进行一次全量审查，覆盖六个维度：文档宣称 vs 实际实现、代码质量与架构一致性、缺陷与边界排查、安全与隐私、测试与构建健康度、性能与依赖。
- 追加专项：AI 调用时机、AI 提示词结构、预计 token 消耗速度。
- 审查方法：**全部实跑**——实际执行 typecheck、单元/集成/性能测试、生产构建与 Playwright E2E，用真实结果而非文档声明下结论。
- 交付形式：在 docs/ 下新增一份独立 Markdown 审查报告，含问题清单、P0–P3 分级、证据（file:line）、修复建议。
- 本轮**只报告不修复**：除报告文件外不得改动任何源码、测试、配置或既有文档；实测产生的临时日志在审查结束后清理。

## 产品概述

最终产出是一份可独立阅读的中文审查报告《docs/review-2026-10-18.md》：面向项目负责人，先给总体结论与健康度评分，再以「宣称 vs 实际」对照表、实测结果、分级问题清单、AI 专项分析逐层展开。每条问题都能追溯到具体文件与行号，并给出可执行的修复方向，使读者无需重跑命令即可判断先修什么、值不值得修。

## 核心功能

- 实测核验：运行 typecheck、vitest（单元/集成/性能）、build、Playwright E2E，记录退出码、用例总数、失败明细，与文档给出的历史测试数字逐项对照。
- 声明对照：把 README 与 7 篇 docs 中所有可验证断言（对象仓库数、插件扩展点数量、路由数、各阶段完成状态、性能基线等）整理成对照表，逐条判定符合 / 不符 / 无法验证。
- 架构一致性：核对「视图/组件 → Stores → 领域模块 → Repository → IndexedDB」单向依赖是否有违规、UI 是否越权改状态、引擎内核是否依赖 Vue。
- 缺陷与边界：排查事件溯源重建、事务原子性与幂等、派生 fixpoint、存档分支/回档/导入导出、AI 输出四级权限校验等核心链路的逻辑漏洞与边界问题。
- 安全与隐私：API Key 存储与导出泄漏面、错误脱敏、插件权限默认值与沙箱边界、用户与 AI 文本渲染的注入面。
- 性能与依赖：性能用例实测数据、大历史规模复杂度、构建产物体积、依赖版本与可维护性风险。
- AI 专项：列全 AI 请求触发时机与次数上限；拆解三段式 Prompt 与稳定前缀是否真正稳定（缓存友好）；给出单次请求 token 构成与长会话（100 / 500 / 1000 回合）累计消耗估算，实测与推算明确区分。
- 诚实交付：未验证项、跳过项、失败项如实标注，不把未运行的内容标记为通过；报告附带后续行动建议（不在本轮实施）。

## 技术栈选择

- 完全沿用项目既有工具链，审查不引入任何新依赖：Vue 3.5 + TypeScript 5.7（strict）+ Vite 6 + Vitest 3 + Playwright 1.50 + fake-indexeddb。
- 审查过程为「只读代码 + 单个报告文件写入」，不改动 src/、tests/、配置文件与既有 docs。
- 已确认环境：Windows 11 + PowerShell；node_modules 已安装（`node_modules/.bin/vitest` 存在）；Playwright 浏览器 chromium-1248 已安装；项目**无 .git 仓库**；仓库根目录存在来历不明的 `$null` 文件（前期 PowerShell 产物，应作为卫生问题记录）。

## 实施方案

采用三层方法交叉印证，全部结论必须给出证据来源：

1. **实测层（先跑）**：`npm run typecheck` → `npm run test` → `npm run build` → `npx playwright test`，逐条记录退出码与用例数。日志重定向到 `%TEMP%\lappland-review\`（避免污染仓库）；沙箱中 stdout 可能被过滤，一律以退出码 + 日志文件内容为准判断。
2. **静态审查层**：用 code-explorer 子代理做跨模块批量核对（依赖方向、错误处理、重复实现、模式一致性），用 lsp 技能精确定位符号引用（如 `aiService.generate` 全部调用点、视图层是否直接触碰 db 层），把"违规"变成带 file:line 的证据；用 Web Design Guidelines 技能对 views/components 做一次 UI 合规与可访问性核查。
3. **宣称对照层**：从 README 与 docs/implementation-plan.md、testing.md、plugins.md、data-model.md、architecture.md 中提取全部可验证断言，与实测/静态证据一一比对，输出三态判定表（符合 / 不符 / 无法验证）。

## 实施要点

- 关键命令与证据：
- `npm run typecheck`（vue-tsc --noEmit，strict）。
- `npm run test`（vitest run，含 `src/tests/performance/save-perf.test.ts`；报告 P50/P95 实测值与阈值对照）。
- `npm run build`（含 typecheck；记录产物总大小与各 chunk 体积，注意 sourcemap 已开启会影响体积统计口径）。
- `npx playwright test`：`playwright.config.ts` 的 webServer 会自行执行 `npm run build:only` 并预览于 127.0.0.1:4173（reuseExistingServer: true），不要手动重复起服务；需覆盖 4 个 spec（ai-settings / world-persistence / game-flow / guidance）；若浏览器版本与 1.50 不匹配需 `npx playwright install chromium`（涉及网络，须在报告标注）。
- 待验证的线索（先核实再定性，不得直接写进结论）：`src/db/schema.ts` 的 STORE_NAMES 实为 20 项，而 README 声明「19 个对象仓库」；`prompt-builder.ts` 第 27 行注释称 stablePrefixHash 为 SHA-256，实现却是 FNV-1a（hashString）；`ai-service.ts` callModel 中 `raw === ""` 守卫疑失效（raw 在流式循环外才被清空），可能导致质量重试重复流式叠加 onDelta；`context-builder.ts` 为近期上下文预留 25% 预算，但 `ai-service.ts` 传 `recentText: ""`（预算空耗）；实现 11 类扩展点与 README「11 类扩展点」是否一致。
- AI 专项分析口径：调用时机 = 每次玩家行动 1 次（submitAction → generateNarration）+ 手动 retryNarration + 质量重试最多 2 次 + 网络重试最多 2 次（最坏理论值需在报告中点明）；Prompt = systemInstructions + worldRulesSection + outputSchemaSection 组成的稳定前缀 + 动态状态 + 输出约束；token 估算以 `estimateTokens` 口径（CJK 1 字≈1 token）、默认 maxContextTokens 32000、retrievalTopK 12、摘要间隔 50 回合为参数，给出单次构成表与长会话累计表，并标注哪些数字来自实测、哪些是静态推算及推算公式。
- 约束与卫生：唯一允许写入的文件是 `docs/review-2026-10-18.md`；临时日志放系统临时目录并在收尾删除；报告必须包含「未能覆盖或无法验证的项」一节；不实施任何修复建议。
- 报告结构：① 审查范围与方法（命令、时间、环境）② 总体结论与健康度评分 ③ 实测结果与宣称对照表 ④ 问题清单（P0 阻断 / P1 严重 / P2 一般 / P3 建议，含现象、证据、影响、复现、建议）⑤ 六维度明细 ⑥ AI 专项（调用时机 / 提示词 / token 估算）⑦ 未覆盖项 ⑧ 后续行动建议。

## 目录结构

```text
c:/项目/AI-RPG游戏框架/
├── docs/
│   └── review-2026-10-18.md        # [NEW] 唯一新增文件：全量审查报告（中文，含分级问题清单与证据）
├── src/ tests/ *.json *.ts         # 只读：不得修改任何既有文件
└── %TEMP%/lappland-review/*.log    # 临时实测日志（收尾删除，不入库）
```

## Agent Extensions

### SubAgent

- **code-explorer**
- Purpose: 以 very thorough 级别对 src/modules、src/db、src/app/stores、src/views 做跨模块批量核对（分层依赖方向、错误处理吞异常、重复实现、模式一致性），产出带 file:line 的可疑点清单。
- Expected outcome: 一份可被报告直接引用的违规/风险清单，覆盖架构一致性与代码质量两个维度。

### Skill

- **lsp-code-analysis**
- Purpose: 用语义检索精确定位关键符号的定义与全部引用（如 aiService.generate、repository 被视图直接引用、引擎模块对 Vue 的依赖），替代纯文本猜测。
- Expected outcome: 关键调用面证据（定义处 + 引用清单），支撑「单向依赖是否被违反」的判定。
- **Web Design Guidelines**
- Purpose: 对 src/views（16 个）与 src/components（11 个）做一次 Web Interface Guidelines 合规核查（可访问性、键盘可用、对比度、表单语义、布局排版），作为全量审查中 UI 子项。
- Expected outcome: UI 层问题清单（含严重度），并入报告的代码质量与安全维度。
- **Self-Improving Agent**
- Purpose: 记录审查执行中遇到的环境与工具问题（stdout 过滤、浏览器版本不匹配、命令报错）及其有效应对方式，避免后续重复踩坑。
- Expected outcome: 可复用的环境坑点记录，并在报告中单列一节呈现。