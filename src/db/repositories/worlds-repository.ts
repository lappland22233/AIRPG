/**
 * 世界定义仓库。
 */

import type { WorldDefinition } from "@/types/world";
import { normalizeWorldDefinition } from "@/modules/world/world-serializer";
import { BaseRepository } from "./base-repository";

export class WorldsRepository extends BaseRepository<WorldDefinition> {
  constructor() {
    super("worlds");
  }

  override async getAll(): Promise<WorldDefinition[]> {
    return (await super.getAll()).map(normalizeWorldDefinition);
  }

  async listByUpdated(): Promise<WorldDefinition[]> {
    const all = await this.getAll();
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  override async get(id: string): Promise<WorldDefinition | undefined> {
    const world = await super.get(id);
    return world ? normalizeWorldDefinition(world) : undefined;
  }

  async findByName(name: string): Promise<WorldDefinition[]> {
    const all = await this.getAll();
    return all.filter((w) => w.name === name);
  }
}

export const worldsRepository = new WorldsRepository();
