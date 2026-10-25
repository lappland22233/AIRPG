/**
 * 内置示例插件：炼金扩展包。
 * 演示：行动类型（走统一管道）、插件事件 + 归约器、任务条件、记忆抽取器、
 * 叙事钩子、调试标签、以及在授权后注册的公式覆写与 UI 面板。
 */

import type { PluginApi, PluginManifest, PluginModule } from "@/types";
import AlchemyPanel from "./AlchemyPanel.vue";
import AlchemyTrace from "./AlchemyTrace.vue";

export const manifest: PluginManifest = {
  id: "worldloom.example.alchemy-pack",
  name: "示例：炼金扩展包",
  version: "1.0.0",
  engineRange: ">=0.1.0 <1.0.0",
  schemaVersion: 1,
  entry: "builtin:example-alchemy-pack",
  permissions: [
    "actionType:register",
    "eventType:register",
    "questCondition:register",
    "memoryExtractor:register",
    "narrativeHook:register",
    "debugTab:register",
    "storage:namespaced",
    "formula:override",
    "uiPanel:register",
  ],
  extensionPoints: [
    { kind: "actionType", target: "brew_elixir" },
    { kind: "eventType", target: "PLUGIN:ELIXIR_BREWED" },
    { kind: "questCondition", target: "has-brewed-elixir" },
    { kind: "memoryExtractor", target: "elixir-memory" },
    { kind: "narrativeHook", target: "alchemy-tone" },
    { kind: "debugTab", target: "alchemy-trace" },
    { kind: "formula", target: "maxHp" },
    { kind: "uiPanel", target: "alchemy-panel" },
  ],
  saveData: "included",
  description: "演示插件扩展点：新行动类型、插件事件归约、任务条件、记忆抽取、叙事钩子与 UI 面板",
  author: "worldloom",
};

export function setup(api: PluginApi): void {
  // 行动类型：花费金币调配药剂（走统一管道，产出核心事件 + 插件事件）
  api.registerActionType({
    type: "brew_elixir",
    label: "调配药剂",
    description: "消耗金币调配药剂，获得临时增益",
    parameterSchema: {
      type: "object",
      properties: {
        potency: { type: "number", minimum: 1, maximum: 10 },
      },
      required: ["potency"],
      additionalProperties: false,
    },
    execute(input, ctx) {
      const potency = Math.max(1, Math.min(10, Number(input.parameters.potency ?? 1)));
      const cost = potency * 5;
      const currencyId = ctx.gameState?.world.currencies[0]?.id ?? "gold";
      return [
        {
          type: "GOLD_CHANGED",
          actorId: input.actorId,
          payload: { currencyId, delta: -cost, reason: "调配药剂" },
          reason: "药剂成本",
          importance: "B",
        },
        {
          type: "PLUGIN:ELIXIR_BREWED",
          actorId: input.actorId,
          payload: { potency, effectId: "elixir_buff", turns: 3 },
          reason: "调配成功",
          importance: "B",
        },
      ];
    },
  });

  // 插件事件 + 归约器：写入角色状态效果（权威状态由事件归约变更）
  api.registerEventType({
    type: "PLUGIN:ELIXIR_BREWED",
    description: "调配出药剂（插件事件）",
    importance: "B",
    payloadSchema: {
      type: "object",
      properties: { potency: { type: "number" }, effectId: { type: "string" }, turns: { type: "number" } },
      required: ["potency", "effectId"],
      additionalProperties: false,
    },
    reduce(state, event) {
      const character = state.characters.get(String(event.actorId));
      if (!character) return;
      character.statusEffects.push({
        effectId: String(event.payload.effectId),
        sourceEventId: event.id,
        remainingTurns: Number(event.payload.turns ?? 1),
        magnitude: Number(event.payload.potency),
      });
    },
  });

  // 任务条件
  api.registerQuestCondition({
    id: "has-brewed-elixir",
    evaluate: (_input, ctx) =>
      ctx.listCharacters().some((c) => c.statusEffects.some((e) => e.effectId === "elixir_buff")),
  });

  // 记忆抽取器
  api.registerMemoryExtractor({
    id: "elixir-memory",
    extract: (events) =>
      events
        .filter((e) => e.type === "PLUGIN:ELIXIR_BREWED")
        .map((e) => ({
          category: "plugin",
          subjectIds: [String(e.actorId ?? "")].filter(Boolean),
          relatedEntityIds: [],
          content: `调配了效力 ${String(e.payload.potency)} 的药剂`,
          sourceEventIds: [e.id],
          importance: 0.5,
          importanceLevel: "B" as const,
          factKind: "certain" as const,
          validFrom: e.occurredAt,
          tags: ["炼金"],
        })),
  });

  // 叙事钩子
  api.registerNarrativeHook({
    id: "alchemy-tone",
    phase: "before_generate",
    handler: () => ({ promptAddendum: "若本轮涉及炼金或药剂，用气味与色泽的细节呈现。" }),
  });

  // 命名空间存储（示例如：记录调配次数）
  void api.storage.keys();

  // 敏感权限：仅在授权后注册
  if (api.hasPermission("debugTab:register")) {
    api.registerDebugTab({ id: "alchemy-trace", title: "炼金追踪", componentKey: "AlchemyTrace" });
  }
  if (api.hasPermission("uiPanel:register")) {
    api.registerUiComponent("AlchemyPanel", AlchemyPanel);
    api.registerUiComponent("AlchemyTrace", AlchemyTrace);
    api.registerUiPanel({ id: "alchemy-panel", title: "炼金台", location: "game-right", componentKey: "AlchemyPanel" });
  }
  if (api.hasPermission("formula:override")) {
    api.registerFormula({ name: "maxHp", expression: "55 + 5 * constitution", overrideBuiltin: true });
  }
}

export const exampleAlchemyPack: PluginModule = { manifest, setup };
