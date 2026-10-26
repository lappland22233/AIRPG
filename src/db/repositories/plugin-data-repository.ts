/**
 * 插件命名空间数据仓库（pluginData）。
 */

import type { PluginDataRecord } from "@/types";
import type { WorldId } from "@/types/common";
import { BaseRepository } from "./base-repository";

export function pluginDataId(worldId: WorldId, pluginId: string, key: string): string {
  return JSON.stringify([worldId, pluginId, key]);
}

export function legacyPluginDataId(pluginId: string, key: string): string {
  return `${pluginId}:${key}`;
}

export class PluginDataRepository extends BaseRepository<PluginDataRecord> {
  constructor() {
    super("pluginData");
  }

  async byPlugin(pluginId: string): Promise<PluginDataRecord[]> {
    return this.byIndex("pluginId", pluginId);
  }

  async byWorld(worldId: WorldId): Promise<PluginDataRecord[]> {
    return this.byIndex("worldId", worldId);
  }

  async byWorldAndPlugin(worldId: WorldId, pluginId: string): Promise<PluginDataRecord[]> {
    return this.byIndex("worldId_pluginId", [worldId, pluginId]);
  }

  async legacyByPlugin(pluginId: string): Promise<PluginDataRecord[]> {
    return (await this.byPlugin(pluginId)).filter((record) => !record.worldId);
  }
}

export const pluginDataRepository = new PluginDataRepository();
