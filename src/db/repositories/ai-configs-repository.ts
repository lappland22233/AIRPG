/**
 * AI 配置仓库。
 */

import type { AiConfig } from "@/types";
import { BaseRepository } from "./base-repository";

export class AiConfigsRepository extends BaseRepository<AiConfig> {
  constructor() {
    super("aiConfigs");
  }

  async listForWorld(worldId: string): Promise<AiConfig[]> {
    return this.byIndex("worldId", worldId);
  }

  async globalConfigs(): Promise<AiConfig[]> {
    const all = await this.getAll();
    return all.filter((c) => !c.worldId);
  }
}

export const aiConfigsRepository = new AiConfigsRepository();
