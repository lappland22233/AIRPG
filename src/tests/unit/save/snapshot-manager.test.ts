import { describe, expect, it } from "vitest";
import { classifySnapshotTrigger } from "@/modules/save/snapshot-manager";
import type { GameEvent } from "@/types";

function evt(type: string): GameEvent {
  return { type } as unknown as GameEvent;
}

describe("快照触发判定", () => {
  it("角色死亡 / 规则变更 / 任务重大 / 阵营变化优先于周期", () => {
    expect(classifySnapshotTrigger([evt("CHARACTER_DIED")], 3)).toBe("character_death");
    expect(classifySnapshotTrigger([evt("RULESET_CHANGED")], 3)).toBe("ruleset_change");
    expect(classifySnapshotTrigger([evt("QUEST_COMPLETED")], 3)).toBe("quest_major");
    expect(classifySnapshotTrigger([evt("QUEST_FAILED")], 3)).toBe("quest_major");
    expect(classifySnapshotTrigger([evt("FACTION_REPUTATION_CHANGED")], 3)).toBe("faction_change");
  });

  it("重大事件优先于周期性触发", () => {
    expect(classifySnapshotTrigger([evt("CHARACTER_DIED")], 25)).toBe("character_death");
  });

  it("每 25 回合周期性触发；普通事件不触发", () => {
    expect(classifySnapshotTrigger([evt("PLAYER_MOVED")], 25)).toBe("periodic");
    expect(classifySnapshotTrigger([evt("PLAYER_MOVED")], 24)).toBeNull();
    expect(classifySnapshotTrigger([evt("PLAYER_MOVED")], 0)).toBeNull();
  });
});
