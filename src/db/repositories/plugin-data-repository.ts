/**
 * 插件命名空间数据仓库（pluginData）。
 */

import type { PluginDataRecord } from "@/types";
import { BaseRepository } from "./base-repository";

export function pluginDataId(pluginId: string, key: string): string {
  return `${pluginId}:${key}`;
}

export class PluginDataRepository extends BaseRepository<PluginDataRecord> {
  constructor() {
    super("pluginData");
  }

  async byPlugin(pluginId: string): Promise<PluginDataRecord[]> {
    return this.byIndex("pluginId", pluginId);
  }
}

export const pluginDataRepository = new PluginDataRepository();
