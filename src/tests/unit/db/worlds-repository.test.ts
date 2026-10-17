import { describe, expect, it, beforeEach } from "vitest";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { resetDbSingletonForTests } from "@/db/indexed-db";
import { createEmptyWorld } from "@/modules/world";
import type { WorldDefinition } from "@/types";

async function freshDb(): Promise<void> {
  resetDbSingletonForTests();
  // 每个用例使用唯一库名不可行（单例名固定），改为清空 worlds 仓库
  const all = await worldsRepository.getAll();
  await worldsRepository.deleteMany(all.map((w) => w.id));
}

describe("WorldsRepository", () => {
  let world: WorldDefinition;

  beforeEach(async () => {
    await freshDb();
    world = createEmptyWorld("测试世界");
  });

  it("put/get 往返一致", async () => {
    await worldsRepository.put(world);
    const loaded = await worldsRepository.get(world.id);
    expect(loaded?.name).toBe("测试世界");
    expect(loaded?.ruleset.formulas.maxHp).toBe("50 + 5 * constitution");
  });

  it("getAll + listByUpdated 按更新时间倒序", async () => {
    const a = createEmptyWorld("A");
    const b = createEmptyWorld("B");
    b.updatedAt = a.updatedAt + 1000;
    await worldsRepository.putMany([a, b]);
    const list = await worldsRepository.listByUpdated();
    expect(list.map((w) => w.name)).toEqual(["B", "A"]);
  });

  it("delete 删除后 get 返回 undefined", async () => {
    await worldsRepository.put(world);
    await worldsRepository.delete(world.id);
    expect(await worldsRepository.get(world.id)).toBeUndefined();
  });

  it("byIndex 按 updatedAt 查询", async () => {
    await worldsRepository.put(world);
    const found = await worldsRepository.byIndex("updatedAt", world.updatedAt);
    expect(found.some((w) => w.id === world.id)).toBe(true);
  });

  it("count 反映数量", async () => {
    expect(await worldsRepository.count()).toBe(0);
    await worldsRepository.put(world);
    expect(await worldsRepository.count()).toBe(1);
  });
});
