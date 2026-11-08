/**
 * 世界校验：结构、引用完整性、数值范围、公式语法白名单。
 */

import type { WorldDefinition } from "@/types/world";
import { WORLD_SCHEMA_VERSION } from "./world-schema";

export interface ValidationIssue {
  path: string;
  message: string;
  severity: "error" | "warning";
}

export interface ValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

const FORMULA_ALLOWED = /^[a-zA-Z0-9_+\-*/^()., ]*$/;
const FORMULA_FUNCTIONS = ["min", "max", "clamp", "floor", "ceil", "abs", "round"];

/** 公式语法白名单检查（完整解析求值在阶段 2 formula-registry） */
export function checkFormulaSyntax(expression: string): string | null {
  const trimmed = expression.trim();
  if (trimmed.length === 0) return "公式为空";
  if (!FORMULA_ALLOWED.test(trimmed)) {
    return `公式含不允许的字符：${expression}`;
  }
  const identifiers = trimmed.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) ?? [];
  for (const id of identifiers) {
    if (FORMULA_FUNCTIONS.includes(id)) continue;
    if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(id)) continue;
    return `无法解析的标识符：${id}`;
  }
  // 函数调用白名单：`标识符(` 形式必须指向已注册函数
  const calls = trimmed.match(/[a-zA-Z_][a-zA-Z0-9_]*\s*\(/g) ?? [];
  for (const call of calls) {
    const fn = call.replace(/\s*\($/, "");
    if (!FORMULA_FUNCTIONS.includes(fn)) {
      return `不允许的函数调用：${fn}`;
    }
  }
  // 括号配平
  let depth = 0;
  for (const ch of trimmed) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth < 0) return "公式括号不匹配";
  }
  if (depth !== 0) return "公式括号不匹配";
  return null;
}

function collectIds(items: Array<{ id: string }>): Set<string> {
  return new Set(items.map((i) => i.id));
}

export function validateWorld(world: WorldDefinition): ValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  const err = (path: string, message: string): void => {
    errors.push({ path, message, severity: "error" });
  };
  const warn = (path: string, message: string): void => {
    warnings.push({ path, message, severity: "warning" });
  };

  // ---- 基本 ----
  if (!world.id) err("id", "缺少世界 ID");
  if (!world.name || world.name.trim().length === 0) err("name", "世界名称不能为空");
  else if (world.name.length > 60) warn("name", "世界名称过长（>60 字符）");
  if (!world.description || world.description.trim().length === 0) warn("description", "建议填写世界简介");
  if (world.schemaVersion !== WORLD_SCHEMA_VERSION) {
    warn("schemaVersion", `世界 schema 版本 ${world.schemaVersion} 与当前 ${WORLD_SCHEMA_VERSION} 不一致，导入时将尝试迁移`);
  }

  // ---- 剧情骨架（可选，兼容旧世界） ----
  if (world.story) {
    const story = world.story;
    for (const field of ["premise", "centralConflict"] as const) {
      if (typeof story[field] !== "string" || story[field].length > 600) err(`story.${field}`, "剧情文本必须为 600 字以内的字符串");
    }
    if (story.divergencePolicy !== undefined && (typeof story.divergencePolicy !== "string" || story.divergencePolicy.length > 600)) err("story.divergencePolicy", "分支约定须为 600 字以内的文本");
    if (!Array.isArray(story.canon) || story.canon.length > 12 || story.canon.some((fact) => typeof fact !== "string" || fact.length > 300)) err("story.canon", "固定事实最多 12 条，每条不超过 300 字");
    if (!Array.isArray(story.milestones) || story.milestones.length > 8) err("story.milestones", "剧情节点最多 8 个");
    else {
      const ids = new Set<string>();
      for (const beat of story.milestones) {
        if (!beat || typeof beat !== "object") { err("story.milestones", "剧情节点必须为对象"); continue; }
        if (typeof beat.id !== "string" || !/^[a-z0-9][a-z0-9_-]{2,63}$/.test(beat.id) || ids.has(beat.id)) err("story.milestones", "剧情节点 ID 非法或重复");
        ids.add(beat.id);
        if (typeof beat.title !== "string" || !beat.title.trim() || beat.title.length > 60 || typeof beat.situation !== "string" || !beat.situation.trim() || beat.situation.length > 600) err(`story.milestones.${beat.id}`, "节点须有标题（≤60 字）和局势（≤600 字）");
        if (beat.questId && !world.quests.some((quest) => quest.id === beat.questId)) err(`story.milestones.${beat.id}.questId`, "关联任务不存在");
      }
    }
  }

  // ---- 属性 ----
  const attrIds = collectIds(world.attributeDefinitions);
  if (attrIds.size !== world.attributeDefinitions.length) err("attributes", "属性 ID 重复");
  for (const attr of world.attributeDefinitions) {
    if (!Number.isInteger(attr.min) || !Number.isInteger(attr.max) || !Number.isInteger(attr.defaultValue)) {
      err(`attributes.${attr.id}`, "属性取值必须是整数");
    }
    if (attr.min < 0 || attr.max > 1000) err(`attributes.${attr.id}`, "属性范围必须在 0~1000 内");
    if (attr.min > attr.max) err(`attributes.${attr.id}`, "最小值大于最大值");
    if (attr.defaultValue < attr.min || attr.defaultValue > attr.max) {
      err(`attributes.${attr.id}`, "默认值超出取值范围");
    }
  }
  if (world.attributeDefinitions.filter((a) => a.isPrimary).length === 0) {
    warn("attributes", "没有主属性，升级分配将不可用");
  }

  // ---- 货币 ----
  const currencyIds = collectIds(world.currencies);
  if (currencyIds.size !== world.currencies.length) err("currencies", "货币 ID 重复");
  if (currencyIds.size === 0) warn("currencies", "没有定义货币");

  // ---- 技能与初始技能（新增字段均为可选，兼容旧世界） ----
  const skillIds = collectIds(world.skills);
  if (skillIds.size !== world.skills.length) err("skills", "技能 ID 重复");
  for (const skill of world.skills) {
    const path = `skills.${skill.id}`;
    if (!Number.isInteger(skill.maxLevel) || skill.maxLevel < 1) err(`${path}.maxLevel`, "技能等级上限必须为正整数");
    if (skill.target !== undefined && !["self", "ally", "enemy", "any"].includes(skill.target)) err(`${path}.target`, "技能目标只能为 self / ally / enemy / any");
    if (skill.trainable !== undefined && typeof skill.trainable !== "boolean") err(`${path}.trainable`, "自由学习开关必须为布尔值");
    if (skill.cooldownTurns !== undefined && (!Number.isInteger(skill.cooldownTurns) || skill.cooldownTurns < 0)) err(`${path}.cooldownTurns`, "冷却次数必须为非负整数");
    if (skill.cost) {
      if (!["mp", "stamina"].includes(skill.cost.resource)) err(`${path}.cost.resource`, "技能消耗资源只能为 mp / stamina");
      const amount = skill.cost.amount;
      if (typeof amount === "number") {
        if (!Number.isFinite(amount) || amount < 0) err(`${path}.cost.amount`, "技能费用必须为非负有限数值");
      } else if (typeof amount !== "string" || checkFormulaSyntax(amount)) err(`${path}.cost.amount`, "技能费用公式不合法");
    }
    if (skill.damageMultiplier !== undefined && (typeof skill.damageMultiplier !== "string" || checkFormulaSyntax(skill.damageMultiplier))) err(`${path}.damageMultiplier`, "技能伤害倍率公式不合法");
    for (const [index, effect] of (skill.effects ?? []).entries()) {
      if (effect.recipient !== undefined && effect.recipient !== "self" && effect.recipient !== "target") err(`${path}.effects.${index}.recipient`, "效果对象只能为施法者或目标");
      if (effect.kind === "attributeBonus" && effect.temporary) {
        if (!attrIds.has(effect.attribute)) err(`${path}.effects.${index}.attribute`, `效果属性不存在：${effect.attribute}`);
        if (effect.durationTurns !== undefined && (!Number.isInteger(effect.durationTurns) || effect.durationTurns < 1)) err(`${path}.effects.${index}.durationTurns`, "临时属性效果持续次数必须为正整数");
      }
    }
  }
  if (world.initialSkills !== undefined) {
    if (!Array.isArray(world.initialSkills)) err("initialSkills", "初始技能必须为数组");
    else {
      const learned = new Set<string>();
      for (const [index, entry] of world.initialSkills.entries()) {
        const path = `initialSkills.${index}`;
        if (!entry || typeof entry !== "object") { err(path, "初始技能必须为对象"); continue; }
        const skill = world.skills.find((candidate) => candidate.id === entry.skillId);
        if (!skill) err(`${path}.skillId`, `初始技能不存在：${entry.skillId}`);
        if (skill?.type === "active") {
          if (skill.damageMultiplier === undefined && !(skill.effects?.length)) warn(`${path}.skillId`, `初始技能 ${skill.name} 没有可执行效果，请修改效果或取消设为初始技能`);
          if (skill.effects?.some((effect) => effect.kind === "custom" || (effect.kind === "attributeBonus" && !effect.temporary))) warn(`${path}.skillId`, `初始技能 ${skill.name} 包含暂不支持的效果，请修改效果或取消设为初始技能`);
        }
        if (learned.has(entry.skillId)) err(`${path}.skillId`, "初始技能重复");
        learned.add(entry.skillId);
        if (!Number.isInteger(entry.level) || entry.level < 1 || (skill && entry.level > skill.maxLevel)) err(`${path}.level`, "初始技能等级须为技能等级上限内的正整数");
      }
    }
  }

  // ---- 战斗规则 ----
  const combat = world.ruleset.combat;
  if (!["speed", "initiative_roll", "alternating"].includes(combat.turnOrder)) err("ruleset.combat.turnOrder", "未知的战斗行动顺序");
  if (!Number.isInteger(combat.actionPointsPerTurn) || combat.actionPointsPerTurn < 1 || combat.actionPointsPerTurn > 20) err("ruleset.combat.actionPointsPerTurn", "每回合行动点必须为 1~20 的整数");
  if (!["auto", "manual", "prompt"].includes(combat.lootRules)) err("ruleset.combat.lootRules", "战利品模式只能为 auto / manual / prompt");
  for (const key of ["allowRetreat", "allowSurrender", "deathEnabled"] as const) {
    if (typeof combat[key] !== "boolean") err(`ruleset.combat.${key}`, "战斗开关必须为布尔值");
  }

  // ---- 地点与连接 ----
  const locationIds = collectIds(world.locations);
  if (locationIds.size !== world.locations.length) err("locations", "地点 ID 重复");
  if (world.locations.length === 0) warn("locations", "世界没有任何地点，启动检查将失败");
  for (const loc of world.locations) {
    if (loc.dangerLevel < 0 || loc.dangerLevel > 10) err(`locations.${loc.id}`, "危险等级须在 0~10");
    for (const cond of loc.enterConditions ?? []) {
      if (cond.kind === "attribute" && !attrIds.has(cond.attribute)) {
        err(`locations.${loc.id}`, `进入条件引用未定义属性：${cond.attribute}`);
      }
    }
  }
  for (const conn of world.connections) {
    if (!locationIds.has(conn.fromId)) err(`connections.${conn.id}`, `起点不存在：${conn.fromId}`);
    if (!locationIds.has(conn.toId)) err(`connections.${conn.id}`, `终点不存在：${conn.toId}`);
    if (conn.travelMinutes < 0) err(`connections.${conn.id}`, "旅行时间不能为负");
  }
  // 连通性提示（仅 warning）
  if (world.locations.length > 1 && world.connections.length === 0) {
    warn("connections", "多个地点之间没有连接，玩家将无法移动");
  } else if (world.locations.length > 1) {
    const spawnId = world.locations.find((l) => l.discoveredByDefault)?.id ?? world.locations[0]?.id;
    if (spawnId) {
      const reachable = new Set<string>([spawnId]);
      const queue = [spawnId];
      const connMap = new Map<string, string[]>();
      for (const l of world.locations) connMap.set(l.id, []);
      for (const conn of world.connections) {
        if (connMap.has(conn.fromId)) connMap.get(conn.fromId)!.push(conn.toId);
        if (conn.bidirectional && connMap.has(conn.toId)) connMap.get(conn.toId)!.push(conn.fromId);
      }
      while (queue.length > 0) {
        const curr = queue.shift()!;
        for (const next of connMap.get(curr) ?? []) {
          if (!reachable.has(next)) {
            reachable.add(next);
            queue.push(next);
          }
        }
      }
      const unreachable = world.locations.filter((l) => !reachable.has(l.id));
      if (unreachable.length > 0) {
        warn("locations", `以下地点从初始出生点无法到达（连通孤岛）：${unreachable.map((l) => l.name || l.id).join("、")}`);
      }
    }
  }

  // ---- 物品与配方 ----
  const itemIds = collectIds(world.items ?? []);
  if (itemIds.size !== (world.items?.length ?? 0)) err("items", "物品 ID 重复");
  for (const item of world.items ?? []) {
    if (item.currencyId && !currencyIds.has(item.currencyId)) {
      err(`items.${item.id}`, `物品计价货币不存在：${item.currencyId}`);
    }
  }
  for (const recipe of world.recipes ?? []) {
    for (const mat of recipe.inputMaterials ?? []) {
      if (!itemIds.has(mat.itemId)) err(`recipes.${recipe.id}`, `配方所需原料不存在：${mat.itemId}`);
    }
    for (const out of recipe.outputItems ?? []) {
      if (!itemIds.has(out.itemId)) err(`recipes.${recipe.id}`, `配方产物不存在：${out.itemId}`);
    }
  }

  // ---- 任务 ----
  const questIds = collectIds(world.quests);
  if (questIds.size !== world.quests.length) err("quests", "任务 ID 重复");

  // 任务前置条件环路检测（DAG）
  const questAdj = new Map<string, string[]>();
  for (const q of world.quests) questAdj.set(q.id, [...q.prerequisites]);
  const visitedQuest = new Map<string, "visiting" | "visited">();
  for (const q of world.quests) {
    if (!visitedQuest.has(q.id)) {
      const dfs = (curr: string, path: string[]) => {
        visitedQuest.set(curr, "visiting");
        for (const pre of questAdj.get(curr) ?? []) {
          if (visitedQuest.get(pre) === "visiting") {
            err(`quests.${curr}`, `任务前置依赖构成环路死锁：${[...path, pre].join(" -> ")}`);
          } else if (!visitedQuest.has(pre)) {
            dfs(pre, [...path, pre]);
          }
        }
        visitedQuest.set(curr, "visited");
      };
      dfs(q.id, [q.id]);
    }
  }
  for (const quest of world.quests) {
    if (quest.timeoutTurns !== undefined && (!Number.isSafeInteger(quest.timeoutTurns) || quest.timeoutTurns < 1)) err(`quests.${quest.id}.timeoutTurns`, "任务时限必须为安全范围内的正整数");
    for (const pre of quest.prerequisites) {
      if (!questIds.has(pre)) err(`quests.${quest.id}`, `前置任务不存在：${pre}`);
    }
    for (const ex of quest.mutuallyExclusiveWith ?? []) {
      if (!questIds.has(ex)) err(`quests.${quest.id}`, `互斥任务不存在：${ex}`);
    }
    for (const loc of quest.relatedLocations) {
      if (!locationIds.has(loc)) err(`quests.${quest.id}`, `关联地点不存在：${loc}`);
    }
    // 关联角色为运行时实体，在游戏启动时（阶段 2）对照角色列表校验
    if (quest.stages.length === 0) warn(`quests.${quest.id}`, "任务没有定义阶段");
    if (quest.rewards.currencies) {
      for (const cur of Object.keys(quest.rewards.currencies)) {
        if (!currencyIds.has(cur)) err(`quests.${quest.id}`, `奖励货币不存在：${cur}`);
      }
    }
    if (quest.rewards.items) {
      for (const item of quest.rewards.items) {
        if (!itemIds.has(item.itemId)) err(`quests.${quest.id}`, `奖励物品不存在：${item.itemId}`);
      }
    }
  }

  // ---- NPC 名册 ----
  const npcs = world.npcs ?? [];
  const npcIds = collectIds(npcs);
  if (npcIds.size !== npcs.length) err("npcs", "NPC ID 重复");
  if (npcs.length > 0) {
    const factionIds = collectIds(world.factions);
    for (const npc of npcs) {
      if (!locationIds.has(npc.locationId)) err(`npcs.${npc.id}`, `所在地点不存在：${npc.locationId}`);
      if (npc.factionId && !factionIds.has(npc.factionId)) {
        err(`npcs.${npc.id}`, `所属势力不存在：${npc.factionId}`);
      }
      if ((npc.level ?? 1) < 1) err(`npcs.${npc.id}`, "NPC 等级必须 ≥ 1");
      // 个性提示词：进入提示词，写成小作文会挤占上下文（截断是兜底，作者应当自己控制）
      if (npc.personality && npc.personality.length > MAX_PERSONALITY_LENGTH) {
        warn(`npcs.${npc.id}`, `个性提示词过长（${npc.personality.length} > ${MAX_PERSONALITY_LENGTH} 字），提示词里会被截断`);
      }
      // 初始关系：四维与好感度的取值范围
      const rel = npc.initialRelationship;
      if (rel) {
        for (const [key, value] of Object.entries(rel)) {
          if (value === undefined) continue;
          if (!Number.isFinite(value) || value < -100 || value > 100) {
            err(`npcs.${npc.id}.initialRelationship.${key}`, `初始关系必须在 -100..100：${String(value)}`);
          }
        }
      }
      // 招募门禁条件校验
      const recruit = npc.recruitment;
      if (recruit) {
        if (recruit.minFavorability !== undefined && (!Number.isFinite(recruit.minFavorability) || recruit.minFavorability < -100 || recruit.minFavorability > 100)) {
          err(`npcs.${npc.id}.recruitment.minFavorability`, `招募最低好感度必须在 -100..100：${String(recruit.minFavorability)}`);
        }
        if (recruit.minTrust !== undefined && (!Number.isFinite(recruit.minTrust) || recruit.minTrust < -100 || recruit.minTrust > 100)) {
          err(`npcs.${npc.id}.recruitment.minTrust`, `招募最低信任度必须在 -100..100：${String(recruit.minTrust)}`);
        }
        if (recruit.maxHostility !== undefined && (!Number.isFinite(recruit.maxHostility) || recruit.maxHostility < -100 || recruit.maxHostility > 100)) {
          err(`npcs.${npc.id}.recruitment.maxHostility`, `招募最高敌意必须在 -100..100：${String(recruit.maxHostility)}`);
        }
      }
    }
    const companions = npcs.filter((npc) => npc.isCompanion);
    if (companions.length > MAX_INITIAL_COMPANIONS) {
      warn("npcs", `初始队友 ${companions.length} 人超过建议上限 ${MAX_INITIAL_COMPANIONS} 人（运行时队伍上限为 8）`);
    }
  }

  // ---- 结局 ----
  const endingIds = collectIds(world.endings);
  for (const rule of world.ruleset.endingConditions) {
    if (!endingIds.has(rule.endingId)) {
      err("ruleset.endingConditions", `结局条件引用不存在的结局：${rule.endingId}`);
    }
  }
  // 结局选择策略（可选字段：缺省按 influence_weighted 处理，非法取值只告警）
  const endingSelection = world.ruleset.endingSelection as string | undefined;
  if (endingSelection !== undefined && endingSelection !== "first_match" && endingSelection !== "influence_weighted") {
    warn("ruleset.endingSelection", `未知的结局选择策略：${endingSelection}（将按 influence_weighted 处理）`);
  }

  // ---- 周任务（可选块：缺这些字段不报 error，老世界必须能保存）----
  const weeklyRules = world.ruleset.time.weekly;
  if (weeklyRules) {
    if (weeklyRules.periodDays !== undefined && weeklyRules.periodDays < 1) {
      warn("ruleset.time.weekly.periodDays", "周任务周期天数应 ≥ 1");
    }
    if (weeklyRules.questsPerWeek !== undefined && weeklyRules.questsPerWeek < 1) {
      warn("ruleset.time.weekly.questsPerWeek", "每周任务条数应 ≥ 1");
    }
  }
  const weeklyPool = world.weeklyQuestPool;
  if (weeklyPool) {
    const itemIds = collectIds(world.items);
    const seenTemplateIds = new Set<string>();
    for (const tpl of weeklyPool) {
      const path = `weeklyQuestPool.${tpl.id || "(空 id)"}`;
      if (!tpl.id) warn("weeklyQuestPool", "周任务模板 ID 不能为空");
      else if (seenTemplateIds.has(tpl.id)) warn(path, `周任务模板 ID 重复：${tpl.id}`);
      seenTemplateIds.add(tpl.id);
      // 空 successConditions = 立即成功（引擎会补默认条件，但建议显式声明）
      if (!tpl.successConditions || tpl.successConditions.length === 0) {
        warn(path, "建议显式声明非空 successConditions（空条件 = 立即成功）");
      }
      for (const o of tpl.objectives ?? []) {
        if (!o.targetId) {
          warn(`${path}.objectives.${o.objectiveId}`, "目标缺少 targetId");
          continue;
        }
        // targetId 引用存在（talk/kill 允许指向运行时生成的角色，此处仅对照 NPC 名册告警）
        const exists =
          o.type === "reach" ? locationIds.has(o.targetId) : o.type === "collect" ? itemIds.has(o.targetId) : npcIds.has(o.targetId);
        if (!exists) warn(`${path}.objectives.${o.objectiveId}`, `targetId 引用可能不存在：${o.targetId}`);
      }
    }
  }

  // ---- 公式 ----
  const formulaEntries = Object.entries(world.ruleset.formulas);
  for (const [key, value] of formulaEntries) {
    if (typeof value !== "string") continue;
    const issue = checkFormulaSyntax(value);
    if (issue) err(`ruleset.formulas.${key}`, issue);
  }
  if (world.ruleset.formulas.critChance < 0 || world.ruleset.formulas.critChance > 1) {
    err("ruleset.formulas.critChance", "暴击率须在 0~1");
  }
  if (world.ruleset.formulas.critMultiplier <= 0) {
    err("ruleset.formulas.critMultiplier", "暴击倍率必须为正");
  }
  if (world.ruleset.formulas.levelCap < 1) {
    err("ruleset.formulas.levelCap", "等级上限必须 ≥ 1");
  }

  // ---- 叙事配置范围 ----
  const ratios: Array<[string, number]> = [
    ["narrativeConfig.dialogueRatio", world.narrativeConfig.dialogueRatio],
    ["narrativeConfig.npcProactivity", world.narrativeConfig.npcProactivity],
    ["narrativeConfig.explorationFreedom", world.narrativeConfig.explorationFreedom],
    ["narrativeConfig.relationshipPace", world.narrativeConfig.relationshipPace],
    ["narrativeConfig.freshness", world.narrativeConfig.freshness],
  ];
  for (const [path, value] of ratios) {
    if (value < 0 || value > 1) err(path, "取值须在 0~1");
  }

  // ---- 记忆预算比例 ----
  const budget = world.memoryConfig.contextBudget;
  const sum =
    budget.fixedPrefixRatio +
    budget.stateSceneRatio +
    budget.recentRatio +
    budget.memoryRatio +
    budget.outputReserveRatio;
  if (Math.abs(sum - 1) > 0.001) {
    err("memoryConfig.contextBudget", `上下文预算比例之和必须为 1（当前 ${sum.toFixed(3)}）`);
  }

  if (world.memoryConfig.maintenanceSensitivity && !["low", "medium", "high"].includes(world.memoryConfig.maintenanceSensitivity)) {
    err("memoryConfig.maintenanceSensitivity", "记忆维护灵敏度只能为 low / medium / high");
  }
  if (world.memoryConfig.contextLength && !["low", "medium", "high"].includes(world.memoryConfig.contextLength)) {
    err("memoryConfig.contextLength", "上下文长度只能为 low / medium / high");
  }
  if (world.memoryConfig.errorCorrectionMode && !["reflection", "context"].includes(world.memoryConfig.errorCorrectionMode)) {
    err("memoryConfig.errorCorrectionMode", "错误纠正模式只能为 reflection / context");
  }
  for (const [index, correction] of (world.memoryConfig.promptCorrections ?? []).entries()) {
    if (!correction || typeof correction !== "object") {
      err(`memoryConfig.promptCorrections.${index}`, "提示词修正规则必须为有效对象");
      continue;
    }
    if (typeof correction.id !== "string" || !correction.id || typeof correction.issueId !== "string" || !correction.issueId
      || typeof correction.instruction !== "string" || !correction.instruction.trim()) {
      err(`memoryConfig.promptCorrections.${index}`, "提示词修正规则必须包含 ID、来源问题和修正内容");
      continue;
    }
    if (correction.instruction.length > 500) {
      err(`memoryConfig.promptCorrections.${index}.instruction`, "提示词修正规则不能超过 500 字");
    }
  }

  // ---- 检索权重 ----
  const w = world.ruleset.memoryRetention.retentionWeights;
  const wsum = w.relevance + w.importance + w.recency + w.causalRelevance + w.entityMatch;
  if (Math.abs(wsum - 1) > 0.001) {
    err("ruleset.memoryRetention.retentionWeights", `检索权重之和必须为 1（当前 ${wsum.toFixed(3)}）`);
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** 个性提示词的建议长度上限（与 prompt-builder 的截断一致） */
const MAX_PERSONALITY_LENGTH = 200;
/** 初始队友的建议上限（运行时队伍上限为 8） */
const MAX_INITIAL_COMPANIONS = 6;

/** 启动检查：世界是否可以开始游戏 */
export function checkWorldLaunchable(world: WorldDefinition): ValidationResult {
  const base = validateWorld(world);
  if (world.locations.length === 0) {
    base.errors.push({ path: "locations", message: "至少需要一个地点才能开始冒险", severity: "error" });
  }
  if (world.attributeDefinitions.length === 0) {
    base.errors.push({ path: "attributes", message: "至少需要一项属性", severity: "error" });
  }
  return { ...base, ok: base.errors.length === 0 };
}
