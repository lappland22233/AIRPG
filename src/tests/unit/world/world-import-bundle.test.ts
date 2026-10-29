import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useWorldStore } from '@/app/stores/world';
import { createEmptyWorld } from '@/modules/world/world-schema';
import { worldsRepository } from '@/db/repositories/worlds-repository';
import { resetDatabase } from '@/tests/helpers/engine-test-utils';

describe('世界包导入', () => {
  beforeEach(async () => { setActivePinia(createPinia()); await resetDatabase(); });

  it('遇到重复 ID 自动生成副本，并在数据库中保留每个世界', async () => {
    const store = useWorldStore();
    const world = createEmptyWorld('批量世界');
    const result = await store.importWorldJson(JSON.stringify({ format: 'worldloom-worlds-bundle', worlds: [world, world] }));
    const saved = await worldsRepository.getAll();
    expect(result.count).toBe(2);
    expect(saved).toHaveLength(2);
    expect(new Set(saved.map((item) => item.id)).size).toBe(2);
    expect(result.warnings).toHaveLength(1);
  });

  it('任一条目无效时整个世界包不写入', async () => {
    const store = useWorldStore();
    const world = createEmptyWorld('有效世界');
    await expect(store.importWorldJson(JSON.stringify({ format: 'worldloom-worlds-bundle', worlds: [world, { name: '缺少数据' }] }))).rejects.toThrow('第 2 个世界');
    expect(await worldsRepository.getAll()).toHaveLength(0);
  });
});
