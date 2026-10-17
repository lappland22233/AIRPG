/**
 * 插件运行态仓库（阶段 7 使用，阶段 1 仅建库）。
 */

import type { PluginInstance } from "@/types/plugin";
import { BaseRepository } from "./base-repository";

export class PluginInstancesRepository extends BaseRepository<PluginInstance> {
  constructor() {
    super("plugins");
  }

  async listByStatus(status: PluginInstance["status"]): Promise<PluginInstance[]> {
    return this.byIndex("status", status);
  }
}

export const pluginInstancesRepository = new PluginInstancesRepository();
