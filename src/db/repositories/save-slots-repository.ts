/**
 * 存档槽仓库。
 */

import type { SaveSlot } from "@/types/save";
import { BaseRepository } from "./base-repository";

export class SaveSlotsRepository extends BaseRepository<SaveSlot> {
  constructor() {
    super("saveSlots");
  }

  async listForWorld(worldId: string): Promise<SaveSlot[]> {
    const slots = await this.byIndex("worldId", worldId);
    return slots.sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
  }

  async listForTimeline(timelineId: string): Promise<SaveSlot[]> {
    const all = await this.getAll();
    return all.filter((s) => s.timelineId === timelineId).sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
  }

  async listAuto(worldId: string): Promise<SaveSlot[]> {
    const slots = await this.listForWorld(worldId);
    return slots.filter((s) => s.slotType === "auto");
  }

  async listManual(worldId: string): Promise<SaveSlot[]> {
    const slots = await this.listForWorld(worldId);
    return slots.filter((s) => s.slotType === "manual");
  }
}

export const saveSlotsRepository = new SaveSlotsRepository();
