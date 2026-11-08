import { uuid } from "@/db/uuid";
import type { GameEvent, LocationConnection, LocationDefinition } from "@/types";
import { isFiniteNumber } from "@/utils/safe-num";
import { clamp } from "../attribute-calculator";
import { createNpcCharacter } from "../character-factory";
import type { GameState } from "../game-state";
import { requireCharacter, levelCapOf } from "./reducer-utils";

export function applyWorldEvent(state: GameState, event: GameEvent): boolean {
  const p = event.payload;
  switch (event.type) {
    case "NPC_ADDED": {
      // AI 即兴新增角色（auto 层级）：幂等（同 id 已存在则忽略），角色由工厂按世界属性生成，
      // 个性提示词随角色快照保存（进提示词，长篇里人格一致）
      const newId = String(p.newNpcId);
      if (!newId || state.characters.has(newId)) return true;
      const locationId = String(p.locationId);
      if (!state.world.locations.some((l) => l.id === locationId)) return true;
      const levelRaw = Number(p.level);
      const npc = createNpcCharacter(state.world, state.timelineId, {
        id: newId,
        name: String(p.name),
        description: String(p.description ?? ""),
        personality: String(p.personality ?? "") || undefined,
        locationId,
        level: Number.isFinite(levelRaw) ? Math.min(levelCapOf(state), Math.max(1, Math.floor(levelRaw))) : 1,
        factionId: String(p.factionId ?? "") || undefined,
      });
      state.characters.set(npc.id, npc);
      if (p.isCompanion === true) state.party = [...state.party, npc.id];
      return true;
    }
    case "COMPANION_RECRUITED": {
      const companion = state.characters.get(String(p.characterId));
      if (!companion || !companion.alive) return true;
      if (!state.party.includes(companion.id)) state.party = [...state.party, companion.id];
      return true;
    }
    case "COMPANION_DISMISSED": {
      const id = String(p.characterId);
      if (state.party.includes(id)) state.party = state.party.filter((memberId) => memberId !== id);
      return true;
    }
    case "COMPANION_SUMMONED": {
      // 召唤 = 把队友带到玩家身边（地点对齐）；时间推进由行动层另行发出 WORLD_TIME_ADVANCED，
      // 归约器只做确定性的事实变更，保证重放一致
      const companion = state.characters.get(String(p.characterId));
      const player = [...state.characters.values()].find((c) => c.kind === "player");
      if (!companion || !companion.alive || !player) return true;
      companion.locationId = player.locationId;
      const runtime = state.locationRuntime.get(companion.locationId);
      if (runtime) runtime.visitedCount += 1;
      return true;
    }
    case "PRIVATE_SCENE_ENTERED": {
      const player = event.actorId ? state.characters.get(event.actorId) : undefined;
      const npc = state.characters.get(String(p.participantId));
      const originId = String(p.fromLocationId);
      const id = String(p.newLocationId);
      const origin = state.world.locations.find((location) => location.id === originId);
      if (!player || player.kind !== "player" || !npc || npc.kind !== "npc" || !origin || state.world.locations.some((location) => location.id === id)) {
        return true;
      }
      // Moving directly from one private room to another also ends the first
      // room's privacy; revisiting it must not silently reactivate that scene.
      if (origin.privateScene) {
        const { privateScene: _ended, ...openOrigin } = origin;
        state.world = { ...state.world, locations: state.world.locations.map((location) => location.id === originId ? openOrigin : location) };
        state.dynamicLocations = state.dynamicLocations.map((location) => location.id === originId ? openOrigin : location);
      }
      const location: LocationDefinition = {
        id, name: String(p.name), description: `${origin.name}附近的一处小场所。`, type: "interior",
        dangerLevel: origin.dangerLevel, discoveredByDefault: true,
        privateScene: { originId, participantIds: [player.id, npc.id] },
      };
      const connection: LocationConnection = { id: `conn-${originId}-${id}`, fromId: originId, toId: id, travelMinutes: 1, bidirectional: true };
      state.world = { ...state.world, locations: [...state.world.locations, location], connections: [...state.world.connections, connection] };
      state.dynamicLocations = [...state.dynamicLocations, location];
      state.dynamicConnections = [...state.dynamicConnections, connection];
      state.locationRuntime.set(id, {
        id: `loc-rt-${id}`, worldId: state.worldId, timelineId: state.timelineId, locationId: id,
        discovered: true, visitedCount: 1, lastVisitedAt: state.worldTime, occurredEventIds: [event.id],
      });
      player.locationId = id;
      npc.locationId = id;
      return true;
    }
    case "NPC_MOVED": {
      const npc = state.characters.get(String(p.characterId));
      if (!npc || npc.kind !== "npc" || !npc.alive) return true;
      npc.locationId = String(p.toLocationId);
      const runtime = state.locationRuntime.get(npc.locationId);
      if (runtime) {
        runtime.visitedCount += 1;
        runtime.lastVisitedAt = state.worldTime;
        runtime.occurredEventIds.push(event.id);
        if (runtime.occurredEventIds.length > 100) {
          runtime.occurredEventIds = runtime.occurredEventIds.slice(-100);
        }
      }
      return true;
    }
    case "LOCATION_ADDED": {
      // AI 随剧情新增地点（auto 层级）。归约是**幂等**的：同 id 已存在则整体忽略
      // ——重放/快照叠加都会再次遇到同一事件，重复 push 会造成地点重复与连接翻倍。
      const newLocationId = String(p.newLocationId);
      if (!newLocationId || state.world.locations.some((l) => l.id === newLocationId)) return true;
      const fromLocationId = String(p.fromLocationId);
      if (!fromLocationId || !state.world.locations.some((l) => l.id === fromLocationId)) return true;

      const dangerRaw = Number(p.dangerLevel);
      const location: LocationDefinition = {
        id: newLocationId,
        name: String(p.name),
        description: String(p.description),
        type: (String(p.type) as LocationDefinition["type"]) ?? "special",
        dangerLevel: Number.isFinite(dangerRaw) ? Math.min(10, Math.max(0, Math.floor(dangerRaw))) : 1,
        // 由剧情「走到/听说」而产生的地点，视为已发现（否则地图上永远未探索）
        discoveredByDefault: true,
      };
      const minutesRaw = Number(p.travelMinutes);
      const connection: LocationConnection = {
        id: `conn-${fromLocationId}-${newLocationId}`,
        fromId: fromLocationId,
        toId: newLocationId,
        travelMinutes: Number.isFinite(minutesRaw) ? Math.min(1440, Math.max(1, Math.floor(minutesRaw))) : 15,
        bidirectional: p.bidirectional !== false,
      };

      // 双写：world（既有查询零改造）+ 叠加层（随快照/导出持久化）
      state.world = {
        ...state.world,
        locations: [...state.world.locations, location],
        connections: [...state.world.connections, connection],
      };
      state.dynamicLocations = [...state.dynamicLocations, location];
      state.dynamicConnections = [...state.dynamicConnections, connection];
      state.locationRuntime.set(location.id, {
        id: `loc-rt-${location.id}`,
        worldId: state.worldId,
        timelineId: state.timelineId,
        locationId: location.id,
        discovered: true,
        visitedCount: 0,
        occurredEventIds: [],
      });
      return true;
    }
    case "PLAYER_MOVED": {
      const c = requireCharacter(state, String(event.actorId));
      const to = String(p.toLocationId);
      // Leaving ends privacy permanently; future visits to the room are ordinary.
      if (c.kind === "player" && c.locationId !== to) {
        const roomId = c.locationId;
        const current = state.world.locations.find((location) => location.id === roomId);
        if (current?.privateScene) {
          const { privateScene: _ended, ...openLocation } = current;
          state.world = { ...state.world, locations: state.world.locations.map((location) => location.id === roomId ? openLocation : location) };
          state.dynamicLocations = state.dynamicLocations.map((location) => location.id === roomId ? openLocation : location);
        }
      }
      c.locationId = to;
      const runtime = state.locationRuntime.get(to);
      if (runtime) {
        runtime.discovered = true;
        runtime.visitedCount += 1;
        runtime.lastVisitedAt = state.worldTime;
        runtime.occurredEventIds.push(event.id);
        if (runtime.occurredEventIds.length > 100) {
          runtime.occurredEventIds = runtime.occurredEventIds.slice(-100);
        }
      }
      // 队伍跟随：玩家移动时队伍成员同行（归约期同步 = 确定性重放一致；
      // 不为每个队友单独写事件以免日志膨胀——队伍成员集合本身也在事件日志里，
      // 因此「谁在哪」仍可由重放完全重建）。
      if (c.kind === "player") {
        const followers = Array.isArray(p.followPartyIds) ? p.followPartyIds.map(String).filter((id) => state.party.includes(id)) : state.party;
        for (const memberId of followers) {
          const member = state.characters.get(memberId);
          if (member && member.alive) member.locationId = to;
        }
      }
      return true;
    }
    case "FACTION_REPUTATION_CHANGED": {
      const factionId = String(p.factionId);
      const before = state.factionRelations[factionId] ?? 0;
      // P0 NaN 防御：非有限数的 delta 跳过事件，杜绝阵营关系 NaN 永久污染
      if (!isFiniteNumber(Number(p.delta))) return true;
      state.factionRelations[factionId] = clamp(before + Number(p.delta), -100, 100);
      return true;
    }
    case "WORLD_TIME_ADVANCED": {
      // 防御纵深：时间只能向前推进（单调不回退），且拒绝非有限数（NaN 会污染整个时钟与定时事件）
      const to = Math.floor(Number(p.to));
      if (Number.isFinite(to)) state.worldTime = Math.max(state.worldTime, to);
      return true;
    }
    case "PROMISE_MADE": {
      state.promises.push({
        id: String(p.promiseId),
        npcId: String(p.npcId),
        description: String(p.description),
        madeAt: state.worldTime,
        dueBy: p.dueBy === undefined ? undefined : Number(p.dueBy),
        // 可编程完成条件：引擎据此自动判定（无条件的承诺不接受，见 trade-service）
        trigger:
          p.triggerKind === "reach" || p.triggerKind === "talk" || p.triggerKind === "kill" || p.triggerKind === "collect"
            ? {
                kind: p.triggerKind,
                targetId: p.triggerTargetId === undefined ? undefined : String(p.triggerTargetId),
                required: p.triggerRequired === undefined ? undefined : Math.max(1, Math.floor(Number(p.triggerRequired))),
              }
            : undefined,
        // 事成后交付的报酬（交易约定）：完成承诺时由引擎发放
        rewardGold: p.rewardGold === undefined ? undefined : Math.max(0, Math.floor(Number(p.rewardGold))),
        rewardItems: Array.isArray(p.rewardItems)
          ? (p.rewardItems as Array<{ itemId?: string; quantity?: number }>)
              .filter((item) => !!item?.itemId)
              .map((item) => ({ itemId: String(item.itemId), quantity: Math.max(1, Math.floor(Number(item.quantity) || 1)) }))
          : undefined,
        status: "pending",
        sourceEventId: event.id,
        importance: "S",
      });
      return true;
    }
    case "PROMISE_FULFILLED":
    case "PROMISE_BROKEN": {
      const promise = state.promises.find((x) => x.id === String(p.promiseId));
      if (promise) promise.status = event.type === "PROMISE_FULFILLED" ? "fulfilled" : "broken";
      // 阶段五长局优化：保留全部 pending，已结算承诺保留最新 50 条，防止长局无界堆积
      const settled = state.promises.filter((x) => x.status !== "pending");
      if (settled.length > 50) {
        const keepSettledIds = new Set(settled.slice(-50).map((x) => x.id));
        state.promises = state.promises.filter((x) => x.status === "pending" || keepSettledIds.has(x.id));
      }
      return true;
    }
    case "POI_INTERACTED": {
      const locationId = String(p.locationId);
      const poiId = String(p.poiId);
      const location = state.world.locations.find((l) => l.id === locationId);
      if (location && location.pointsOfInterest) {
        const poi = location.pointsOfInterest.find((item) => item.id === poiId);
        if (poi && p.result === "success") {
          poi.isDepleted = true;
        }
      }
      const rt = state.locationRuntime.get(locationId);
      if (rt && p.result === "success") {
        if (!rt.depletedPoiIds) rt.depletedPoiIds = [];
        if (!rt.depletedPoiIds.includes(poiId)) {
          rt.depletedPoiIds.push(poiId);
        }
        rt.occurredEventIds.push(event.id);
      }
      return true;
    }
    case "TRAVEL_ENCOUNTER_TRIGGERED": {
      return true;
    }
    case "PLAYER_INTENT_DECLARED":
    case "CHARACTER_TALKED":
      // 无状态变化（叙事类事件；任务目标推导见 quest-engine）
      return true;
    case "RULESET_CHANGED": {
      state.rulesetVersion = Number(p.toVersion);
      return true;
    }
    case "ENDING_TRIGGERED": {
      state.currentEndingId = String(p.endingId);
      return true;
    }
    case "FACTION_WAR_DECLARED": {
      const factionAId = String(p.factionAId);
      const factionBId = String(p.factionBId);
      state.activeWars = [
        ...(state.activeWars ?? []),
        { factionAId, factionBId, declaredAt: state.worldTime },
      ];
      if (p.battlegroundLocationId) {
        const bgId = String(p.battlegroundLocationId);
        const bgRt = state.locationRuntime.get(bgId);
        if (bgRt) {
          bgRt.status = "besieged";
          bgRt.travelTimeMultiplier = 2;
        }
      }
      return true;
    }
    case "LOCATION_STATE_CHANGED": {
      const locationId = String(p.locationId);
      const rt = state.locationRuntime.get(locationId);
      if (rt) {
        rt.status = p.newState as any;
        if (p.priceMultiplier !== undefined) rt.priceMultiplier = Number(p.priceMultiplier);
        if (p.travelTimeMultiplier !== undefined) rt.travelTimeMultiplier = Number(p.travelTimeMultiplier);
      }
      return true;
    }
    case "NPC_RELOCATED": {
      const characterId = String(p.characterId);
      const toLocationId = String(p.toLocationId);
      const npc = state.characters.get(characterId);
      if (npc && npc.kind === "npc") {
        npc.locationId = toLocationId;
        const rt = state.locationRuntime.get(toLocationId);
        if (rt) {
          rt.visitedCount += 1;
          rt.occurredEventIds.push(event.id);
        }
      }
      return true;
    }
    case "RUMOR_SPREAD": {
      const factId = String(p.factId);
      const toLocId = String(p.toLocationId);
      const sourceEventId = String(p.sourceEventId ?? event.id);
      const rt = state.locationRuntime.get(toLocId);
      if (rt) {
        rt.occurredEventIds.push(event.id);
        if (!rt.activeRumors) {
          rt.activeRumors = [factId];
        } else if (!rt.activeRumors.includes(factId)) {
          rt.activeRumors.push(factId);
        }
      }
      for (const char of state.characters.values()) {
        if (char.kind === "npc" && char.alive && char.locationId === toLocId) {
          if (!char.knowledge.some((k) => k.factId === factId)) {
            char.knowledge.push({
              factId,
              sourceEventId,
              knowledgeKind: "rumor",
              learnedAt: state.worldTime,
            });
          }
        }
      }
      return true;
    }
    default:
      return false;
  }
}

