# Worldloom Engine 插件开发指南

> 版本：v0.2（阶段 7 已落地；接口实现见 `src/modules/plugin/`，类型契约以 `src/types/plugin.ts` 为准）

## 实现状态（阶段 7 + 沙箱加固）

- **外链插件真沙箱**：`sandbox-host.ts`（iframe 生命周期 / 协议校验 / 权限拦截 / 超时）、`sandbox-bridge.ts`（版本化信封与纯函数校验）、`sandbox-module.ts`（把沙箱插件包装成同构 `PluginModule`）、`host-whitelist.ts`（https 主机白名单，默认空）、`extension-registry.ts`（扩展点占用与冲突检测）。
- **安装门禁**：外链插件必须 `trusted: true`（插件管理页的「完全信任」二次确认）；`saveData` 枚举、依赖 semver、扩展点重复与占用冲突都在安装/启用前拦截。
- manifest 解析与校验：`src/modules/plugin/manifest.ts`（含 semver 范围与引擎兼容性检查）。
- PluginApi 门面与权限强制：`src/modules/plugin/plugin-api.ts`（未声明权限抛 `PluginPermissionError`；注册返回 Disposable）。
- 生命周期：`src/modules/plugin/plugin-manager.ts`（install / enable / disable / uninstall / upgrade / setPermission / restore / 失败阈值隔离）。
- 命名空间存储：`src/modules/plugin/plugin-storage.ts`（`pluginData` 仓库）。
- 扩展点注册表：`ui-registry.ts`（UI 面板/调试标签/组件）、`narrative-hooks.ts`、`memory-extractor-registry.ts`、`plugin-reducer-registry.ts`。
- 内置示例：`src/modules/plugin/builtin/example-rule-pack.ts`（炼金扩展包）。
- 管理界面：`src/views/PluginView.vue`（/plugins）。

### 与设计文档的差异

- `PluginApi` 增加 `registerUiComponent(key, component)`：内置插件在 setup 中注册其 Vue 组件，宿主按 `componentKey` 解析渲染。
- 插件事件必须以 `PLUGIN:` 前缀；其归约由插件提供的 `eventType.reduce` 完成，未注册时该事件被忽略（降级加载）。
- 敏感权限默认不授予；插件应在 setup 内以 `api.hasPermission(...)` 守卫敏感注册，避免因未授权而 setup 失败。

## 1. 概述

插件是 Worldloom Engine 的一等扩展公民：在不修改核心代码的前提下扩展规则、行动、事件、叙事、记忆、AI 适配、UI 与世界模板。

铁律：

- 插件注册的行动/事件**仍然完整经过统一管道**（结构校验 → 权限校验 → 前置校验 → 规则结算 → 事务提交 → 事件日志）。插件不能绕过规则引擎直接写状态。
- 一切能力经 `PluginApi` 门面；**能力边界按来源区分**（见 §2.1）：
  - **内置插件**（`builtin:`）：与宿主同 realm 的 ESM，属首方代码，可注册全部扩展点（含 Vue 组件与同步归约），门面之外的宿主对象**不做隔离**；
  - **外链插件**（https）：运行在 `sandbox="allow-scripts"`（无 `allow-same-origin`）的 iframe 中，属**不透明源** —— 读不到宿主的 localStorage / IndexedDB / DOM / Cookie，能力仅剩可序列化扩展点 + 消息协议 RPC（宿主逐调用检查权限与载荷上限）。
- 插件异常被隔离；连续失败达到阈值自动进入 `isolated` 状态并记录诊断，不会破坏游戏状态与存档。

## 2. Manifest

### 2.1 能力矩阵（内置 vs 外链沙箱）

| 扩展点 / 权限 | 内置插件 | 外链插件（沙箱） | 说明 |
| --- | --- | --- | --- |
| `formula` / `formula:override` | ✅ | ✅ | 表达式字符串，纯声明式 |
| `worldTemplate` / `worldTemplate:register` | ✅ | ✅ | JSON 模板 |
| `narrativeHook` / `narrativeHook:register` | ✅ | ✅ | 异步回调，经 RPC 往返（生成前加提示词 / 生成后改草稿 / 重复时提示） |
| `storage:namespaced` / `log` | ✅ | ✅ | 宿主侧检查权限后代理 |
| `actionType`、`eventType.reduce`、`saveMigrator` | ✅ | ❌ | 需要**同步**回调（行动结算、事件归约、存档迁移都在同步路径上），跨 realm 无法表达 |
| `questCondition`、`memoryExtractor` | ✅ | ❌ | 回调需要宿主 `StateReader`（活对象） |
| `uiPanel`、`debugTab`、`registerUiComponent` | ✅ | ❌ | 需要传递活 Vue 组件 |
| `aiProvider`（`aiProvider:register`） | ✅（敏感权限） | ❌ | 适配器工厂会收到含明文 `apiKey` 的 `AiConfig` —— 等同于密钥外泄通道 |
| `entry` 形式 | `builtin:<moduleId>` | `https://` 且主机在白名单内 | 白名单默认**为空**，需在插件管理页显式加入 |

外链插件声明了 ❌ 的能力时，**安装期直接报错**（fail-closed），不存在「声明了但不生效」的静默降级。

沙箱的诚实边界：它隔离宿主存储与 DOM，**不限制插件的网络出口**。插件仍可自行 `fetch()`，把它通过叙事钩子收到的文本外发；因此安装外链插件必须经过「完全信任」二次确认，且入口主机必须先进白名单。

### 2.2 Manifest 字段

```json
{
  "id": "worldloom.example.rule-pack",
  "name": "示例规则扩展包",
  "version": "1.0.0",
  "engineRange": ">=0.1.0 <1.0.0",
  "schemaVersion": 1,
  "entry": "builtin:example-rule-pack",
  "permissions": ["actionType:register", "formula:override"],
  "extensionPoints": [
    { "kind": "actionType", "target": "meditate" },
    { "kind": "formula", "target": "maxHp" }
  ],
  "saveData": "included",
  "dependencies": {},
  "conflicts": [],
  "description": "演示如何注册行动类型与公式覆写",
  "author": "worldloom"
}
```

> 上例是**内置**插件；外链插件需把 `entry` 换成白名单主机上的 https URL，并只声明 §2.1 中标 ✅ 的扩展点。

```json
{
  "id": "worldloom.example.rule-pack",
  "name": "示例规则扩展包",
  "version": "1.0.0",
  "engineRange": ">=0.1.0 <1.0.0",
  "schemaVersion": 1,
  "entry": "builtin:example-rule-pack",
  "permissions": ["actionType:register", "formula:override"],
  "extensionPoints": [
    { "kind": "actionType", "target": "meditate" },
    { "kind": "formula", "target": "maxHp" }
  ],
  "saveData": "included",
  "dependencies": {},
  "conflicts": [],
  "description": "演示如何注册行动类型与公式覆写",
  "author": "worldloom"
}
```

| 字段 | 说明 |
| --- | --- |
| `id` | 全局唯一，反向域名风格；安装后不可变更更 |
| `version` | semver；升级走同一 id 的版本替换 |
| `engineRange` | 兼容的引擎版本范围（semver range），不兼容则拒绝加载 |
| `schemaVersion` | 依赖的世界数据 Schema 版本 |
| `id` | 反向域名风格，`^[a-z][a-z0-9._-]{0,63}$`（禁止冒号：命名空间主键以冒号分隔） |
| `entry` | `builtin:<module-id>` 或白名单主机上的 `https://*.js`（外链在沙箱 iframe 内动态 import） |
| `permissions` | 声明式权限清单；未声明的能力调用会被拒绝；重复声明去重并告警 |
| `extensionPoints` | 声明式扩展点清单；同 kind+target 重复声明直接报错，启用前与其它插件做占用冲突检测 |
| `saveData` | 导出存档时插件数据处理策略：`included` / `excluded` / `redacted`（非法值直接报错，不静默按 included 处理） |
| `dependencies` / `conflicts` | 依赖与冲突的其他插件；依赖必须是**可解析的 semver 范围**，安装时校验已安装依赖的实际版本 |

## 3. 权限模型

默认最小权限。权限清单：

| 权限 | 能力 |
| --- | --- |
| `actionType:register` | 注册行动类型 |
| `eventType:register` | 注册事件类型 |
| `formula:override` | 覆写内置/世界公式 |
| `questCondition:register` | 注册任务条件求值器 |
| `narrativeHook:register` | 注册叙事钩子 |
| `memoryExtractor:register` | 注册记忆抽取器 |
| `aiProvider:register` | 注册 AI 供应商适配器 |
| `uiPanel:register` | 注册 UI 面板 |
| `worldTemplate:register` | 注册世界模板 |
| `debugTab:register` | 注册调试面板标签 |
| `saveMigrator:register` | 注册存档迁移器 |
| `memory:read` | 读取结构化记忆（检索接口） |
| `memory:write` | 写入结构化记忆（经抽取器/显式调用） |
| `ai:invoke` | 调用 AI 服务（受请求管理约束） |
| `storage:namespaced` | 使用命名空间存储 |

敏感权限（formula:override、memory:read/write、ai:invoke、aiProvider:register、uiPanel:register、saveMigrator:register）需要用户在插件管理页**显式授权**，可随时撤销；撤销后相关调用立即失败并记录日志。

## 4. 扩展点契约

所有扩展点注册返回 `Disposable`，插件停用/卸载时统一反注册。

### 4.1 actionType（行动类型）

```ts
const def: ActionTypeDefinition = {
  type: "meditate",
  label: "冥想",
  description: "恢复少量魔力，推进世界时间",
  parameterSchema: { type: "object", properties: { minutes: { type: "number", minimum: 1, maximum: 120 } }, required: ["minutes"] },
  execute(input, ctx) {
    // 纯函数：只读 ctx.readState，产出待提交事件；禁止直接改状态
    return [{ type: "MP_RESTORED", actorId: input.actorId, targetIds: [], payload: { amount: 5 }, reason: "meditate", importance: "B" }];
  },
};
api.registerActionType(def);
```

### 4.2 eventType / formula / questCondition

```ts
api.registerEventType({ type: "OMEN_SEEN", payloadSchema: {...}, importance: "A", description: "..." });
api.registerFormula({ name: "maxHp", expression: "60 + 6 * constitution", overrideBuiltin: true });
api.registerQuestCondition({ id: "has-met-blacksmith", evaluate: (input, ctx) => ctx.readState.hasMet("blacksmith") });
```

公式表达式为受限语法（标识符、数字、`+ - * / ^`、`min/max/clamp/floor`），由 formula-registry 解析；不允许任意代码。

### 4.3 narrativeHook（叙事钩子）

```ts
api.registerNarrativeHook({
  id: "omen-echo",
  phase: "before_generate",   // before_generate | after_generate | on_repetition
  handler: (payload) => ({ promptAddendum: "若本轮出现异常征兆，用一句环境细节暗示，不得明说。" }),
});
```

### 4.4 memoryExtractor（记忆抽取器）

```ts
api.registerMemoryExtractor({
  id: "promise-tracker",
  extract: (events, ctx) => events.filter(e => e.type === "PROMISE_MADE").map(e => ({ /* MemoryRecord */ })),
});
```

抽取结果经 `memory:write` 权限校验后进入 L3。

### 4.5 aiProvider / uiPanel / worldTemplate / debugTab / saveMigrator

```ts
api.registerAiProvider({ id: "my-responses-adapter", createAdapter: (config) => new MyResponsesAdapter(config) });
api.registerUiPanel({ id: "omen-panel", title: "征兆", location: "game-right", componentKey: "OmenPanel" });
api.registerWorldTemplate({ id: "noir-city", template: noirCityWorld });
api.registerDebugTab({ id: "omen-trace", title: "征兆追踪", componentKey: "OmenTrace" });
api.registerSaveMigrator({ id: "v2-world-lore", fromVersion: 1, toVersion: 2, migrate: (save) => upgraded });
```

`uiPanel`/`debugTab` 的 `componentKey` 指向插件导出的 Vue 组件（插件宿主以 `defineComponent` 包装渲染，组件只能通过注入的只读 props 与命令回调交互）。

## 5. PluginApi

```ts
interface PluginApi {
  readonly pluginId: string;
  registerActionType / registerEventType / registerFormula / registerQuestCondition /
  registerNarrativeHook / registerMemoryExtractor / registerAiProvider /
  registerUiPanel / registerWorldTemplate / registerDebugTab / registerSaveMigrator: (def) => Disposable;
  storage: PluginStorage;      // get/set/delete/keys，命名空间隔离，随存档保存
  log: PluginLogger;           // debug/info/warn/error，输出到调试面板与诊断
  hasPermission(p: PluginPermission): boolean;
}
```

入口约定（内置模块）：

```ts
// src/modules/plugins/builtin/example-rule-pack.ts
export const manifest: PluginManifest = { /* 见上文 */ };
export function setup(api: PluginApi): void { /* 注册扩展点 */ }
export function teardown(): void { /* 可选清理 */ }
```

外链 `.js` 入口在**沙箱 iframe** 内以 ESM 动态导入（入口主机需允许 CORS，且已加入主机白名单），同样导出 `manifest` 与 `setup(api)`；沙箱侧可用的 `api` 子集见 §2.1。

## 6. 生命周期

```
install（写入 manifest + 依赖/冲突检查 + engineRange 校验）
  → enable（授权敏感权限 → setup() → 注册扩展点）
  → disable（反注册全部扩展点，保留数据）
  → uninstall（反注册 + 删除插件数据，需确认）
  → upgrade（同 id 新版本：迁移插件数据后重新 setup）
  → isolate（钩子连续失败达阈值自动进入，可手动恢复）
```

## 7. 存档集成

- 插件数据存于 `pluginData` 仓库（`pluginId:key` 命名空间）。
- 导出 SaveFile 时按各插件 `saveData` 策略处理：`included` 原样导出；`excluded` 不导出；`redacted` **整块丢弃**（当前实现没有「插件提供的脱敏函数」这一机制：脱敏语义由更保守的丢弃代替，缺失任何细粒度脱敏能力）。
- 导入缺插件的存档：孤儿数据保留在 `pluginData`，UI 标记"缺少插件 X 的数据"，用户安装插件后可恢复，不静默丢弃。

## 8. 测试与调试

- 插件测试放在 `src/tests/unit/plugins/`：加载/权限拒绝/异常隔离/扩展点生效/卸载回滚/存档兼容六类断言。
- 调试面板"插件"区域显示：已安装插件、状态、授权、失败计数、最近日志、注册的扩展点清单。
- 开发外链插件时用 `npm run dev` + 本地静态服务器托管 `.js`，manifest.entry 指向该 URL。

## 9. 发布

- 内置插件随引擎仓库分发；外链插件自行托管 `.js` 与 manifest.json。
- 版本兼容以 `engineRange` 声明；引擎大版本升级时维护迁移指南（docs/plugins.md 更新）。
