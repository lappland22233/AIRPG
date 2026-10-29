import { it, expect } from 'vitest';
import { buildGrayHarborWorld } from '@/modules/world/templates/gray-harbor';
import { resetDatabase, startTemplateWorld, weeklyQuestsOf } from '@/tests/helpers/engine-test-utils';
import { createBranch, exportSaveJson, importSaveFile, validateSaveFile } from '@/modules/save';
import { GameRuntime } from '@/modules/engine/turn-pipeline';

it('内置模板含周任务时主线和分支存档均可导出导入', async () => {
  await resetDatabase();
  const world = buildGrayHarborWorld();
  const runtime = await startTemplateWorld(world);
  await runtime.submit({ type: 'rest', actorId: runtime.getPlayer()!.id, parameters: { hours: 1 } });
  expect(weeklyQuestsOf(runtime.getState()).length).toBeGreaterThan(0);
  const branch = await createBranch(world.id, runtime.timelineId, runtime.getState().lastEventSeq, { label: '分支' });
  for (const timelineId of [runtime.timelineId, branch.id]) {
    const json = await exportSaveJson(world.id, timelineId);
    const outcome = await validateSaveFile(json);
    expect(outcome.validation.errors).toEqual([]);
    const imported = await importSaveFile(json);
    const restored = await GameRuntime.load(imported.worldId, imported.timelineId);
    expect(restored && weeklyQuestsOf(restored.getState()).length).toBeGreaterThan(0);
  }
});
