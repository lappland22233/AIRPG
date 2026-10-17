/**
 * 世界定义仓库。
 */

import type { WorldDefinition } from "@/types/world";
import { BaseRepository } from "./base-repository";

export class WorldsRepository extends BaseRepository<WorldDefinition> {
  constructor() {
    super("worlds");
  }

  async listByUpdated(): Promise<WorldDefinition[]> {
    const all = await this.getAll();
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async findByName(name: string): Promise<WorldDefinition[]> {
    const all = await this.getAll();
    return all.filter((w) => w.name === name);
  }
}

export const worldsRepository = new WorldsRepository();
