/**
 * 世界 Store：编排世界 CRUD、导入导出。规则校验在 world 模块内完成。
 */

import { defineStore } from "pinia";
import { ref } from "vue";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { deepClone } from "@/db/clone";
import { uuid } from "@/db/uuid";
import { purgeWorldCascade } from "@/modules/save/cascade-delete-service";
import { createEmptyWorld, findTemplate, parseWorldJson, serializeWorld, validateWorld } from "@/modules/world";
import type { WorldDefinition } from "@/types/world";

export const useWorldStore = defineStore("world", () => {
  const worlds = ref<WorldDefinition[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);

  async function loadWorlds(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      worlds.value = await worldsRepository.listByUpdated();
    } catch (e) {
      error.value = (e as Error).message;
    } finally {
      loading.value = false;
    }
  }

  function getWorld(id: string): WorldDefinition | undefined {
    return worlds.value.find((w) => w.id === id);
  }

  /** 从模板创建世界 */
  async function createFromTemplate(templateId: string): Promise<WorldDefinition> {
    const template = findTemplate(templateId);
    if (!template) throw new Error(`模板不存在：${templateId}`);
    const world = template.build();
    await saveWorld(world);
    return world;
  }

  /** 自由创建：空世界 */
  async function createBlank(name = "未命名世界"): Promise<WorldDefinition> {
    const world = createEmptyWorld(name);
    await saveWorld(world);
    return world;
  }

  /** 保存（校验通过才写入） */
  async function saveWorld(world: WorldDefinition): Promise<void> {
    const result = validateWorld(world);
    if (!result.ok) {
      throw new Error(`世界校验失败：${result.errors.map((e) => `${e.path} ${e.message}`).join("；")}`);
    }
    world.updatedAt = Date.now();
    await worldsRepository.put(world);
    const index = worlds.value.findIndex((w) => w.id === world.id);
    if (index >= 0) worlds.value[index] = world;
    else worlds.value.unshift(world);
    worlds.value.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async function deleteWorld(id: string, cascade = true): Promise<void> {
    if (cascade) {
      await purgeWorldCascade(id);
    } else {
      await worldsRepository.delete(id);
    }
    worlds.value = worlds.value.filter((w) => w.id !== id);
  }

  /** 复制世界（新 ID） */
  async function duplicateWorld(id: string): Promise<WorldDefinition> {
    const source = getWorld(id);
    if (!source) throw new Error("世界不存在");
    const copy: WorldDefinition = {
      ...deepClone(source),
      id: uuid(),
      name: `${source.name} 副本`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await saveWorld(copy);
    return copy;
  }

  function exportWorldJson(world: WorldDefinition): string {
    return serializeWorld(world);
  }

  /**
   * 导入世界 JSON。
   * 若 ID 已存在则分配新 ID（作为副本导入），并在 warnings 中说明。
   */
  async function importWorldJson(json: string): Promise<{ world: WorldDefinition; count: number; warnings: string[] }> {
    let input: unknown;
    try { input = JSON.parse(json); } catch { throw new Error("不是有效的 JSON 文件"); }
    const bundle = input && typeof input === "object" && !Array.isArray(input) &&
      (input as Record<string, unknown>).format === "worldloom-worlds-bundle";
    const entries = bundle ? (input as Record<string, unknown>).worlds : [input];
    if (!Array.isArray(entries) || entries.length === 0) throw new Error("世界包必须包含至少一个世界");
    const existingIds = new Set((await worldsRepository.getAll()).map((w) => w.id));
    const imported: WorldDefinition[] = [];
    const warnings: string[] = [];
    for (const [index, entry] of entries.entries()) {
      const parsed = parseWorldJson(JSON.stringify(entry));
      if (!parsed.ok || !parsed.world) throw new Error(`第 ${index + 1} 个世界：${parsed.errors.join("；")}`);
      warnings.push(...parsed.warnings);
      let world = parsed.world;
      if (existingIds.has(world.id)) {
        world = { ...deepClone(world), id: uuid() };
        warnings.push(`《${world.name}》已存在同 ID 世界，已作为副本导入`);
      }
      existingIds.add(world.id);
      const validation = validateWorld(world);
      if (!validation.ok) throw new Error(`《${world.name}》未通过校验：${validation.errors.map((e) => `${e.path} ${e.message}`).join("；")}`);
      world.updatedAt = Date.now();
      imported.push(world);
    }
    // 先校验全部条目，再用单事务新增，任何失败均不会留下半个世界包。
    await worldsRepository.addMany(imported);
    worlds.value.unshift(...imported);
    worlds.value.sort((a, b) => b.updatedAt - a.updatedAt);
    return { world: imported[0], count: imported.length, warnings };
  }

  return {
    worlds,
    loading,
    error,
    loadWorlds,
    getWorld,
    createFromTemplate,
    createBlank,
    saveWorld,
    deleteWorld,
    duplicateWorld,
    exportWorldJson,
    importWorldJson,
  };
});
