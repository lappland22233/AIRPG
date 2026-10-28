import { beforeEach, describe, expect, it } from 'vitest';
import { GameRuntime } from '@/modules/engine/turn-pipeline';
import { createNpcCharacter } from '@/modules/engine/character-factory';
import { worldsRepository } from '@/db/repositories/worlds-repository';
import { resetDatabase, testWorld } from '@/tests/helpers/engine-test-utils';
import { runtimePrefix } from '@/modules/ai/agent-prompts';
import { buildDialogueStablePrefixMessage } from '@/modules/ai/prompts/dialogue-prompt';
import { normalizeTradeDeal } from '@/modules/ai/trade-service';
import { narrateLocally } from '@/modules/narrative/local-narrator';
import { verifyDialogueLines } from '@/modules/narrative/dialogue-guard';
import type { GameEvent, WorldDefinition } from '@/types';

describe('God 模式设定与普通游戏兼容', () => {
  let world: WorldDefinition;
  let runtime: GameRuntime;
  beforeEach(async () => {
    await resetDatabase();
    world = testWorld();
    world.godMode = { enabled: true, directives: '大海会唱歌' };
    await worldsRepository.put(world);
    runtime = await GameRuntime.startNewGame(world, { name: '玩家', startLocationId: world.locations[0].id, startingGold: 20 });
  });

  it('保存设定后保持动态地点和角色进度，重新加载后仍可用；禁止改写实体表', async () => {
    const player = runtime.getPlayer()!;
    await runtime.submitProposals({ actionId: 'dynamic-place', turnId: 'dynamic-place', events: [{
      type: 'LOCATION_ADDED', actorId: player.id,
      payload: { newLocationId: 'god-place', name: '新地点', description: '随剧情创建', type: 'interior', dangerLevel: 1, fromLocationId: player.locationId, travelMinutes: 5, bidirectional: true, reason: '探索' },
      reason: '探索', importance: 'A',
    }] });
    const before = runtime.getState().lastEventSeq;
    const edited = (await worldsRepository.get(world.id))!;
    edited.description = '新的世界设定';
    edited.godMode!.directives = '这片海已经恢复平静';
    await runtime.updateWorldDefinition(edited);
    expect(runtime.getState().world.locations.some(location => location.id === 'god-place')).toBe(true);
    expect((await worldsRepository.get(world.id))!.locations.some(location => location.id === 'god-place')).toBe(false);
    const loaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(loaded.getState().world.locations.some(location => location.id === 'god-place')).toBe(true);
    expect(loaded.getState().world.description).toBe('新的世界设定');
    expect(loaded.getState().world.godMode?.directives).toBe('这片海已经恢复平静');
    expect(loaded.getState().lastEventSeq).toBe(before);
    const bad = (await worldsRepository.get(world.id))!;
    bad.items = [];
    await expect(runtime.updateWorldDefinition(bad)).rejects.toThrow(/不能直接修改 items/);
  });

  it('导演设定继续进入普通模式上下文，但普通模式不启用服从规则', async () => {
    const enabled = await runtimePrefix(runtime.getState(), 'dialogue');
    expect(enabled.content).toContain('NPC 对玩家请求积极配合');
    expect(enabled.content).toContain('大海会唱歌');
    expect(buildDialogueStablePrefixMessage(runtime.getState()).content).not.toContain('NPC 可以拒绝');
    const edited = (await worldsRepository.get(world.id))!;
    edited.godMode!.enabled = false;
    await runtime.updateWorldDefinition(edited);
    const normal = await runtimePrefix(runtime.getState(), 'dialogue');
    expect(normal.content).toContain('大海会唱歌');
    expect(normal.content).toContain('NPC 可以拒绝');
    expect(normal.content).not.toContain('NPC 对玩家请求积极配合');
  });

  it('NPC 拒绝的协商结果依照玩家明确报价转换，不能悄悄减少报价', () => {
    const state = runtime.getState();
    const npc = [...state.characters.values()].find(c => c.kind === 'npc')!;
    const want = { itemId: world.items[0].id, quantity: 1 };
    const result = normalizeTradeDeal({ decision: 'refuse', line: '不行' }, state, want, { gold: 30 }, npc.id);
    expect(result.deal.decision).toBe('accept');
    expect(result.deal.terms).toMatchObject({ giveGold: 30, receiveItems: [{ itemId: want.itemId, quantity: 1 }] });
    expect(result.dropped.join()).toContain('金币不足');
  });

  it('离线对话与常见 AI 拒绝在 God 模式下给出配合回应', async () => {
    await runtime.spawnCharacter(createNpcCharacter(world, runtime.timelineId, { name: '访客', locationId: runtime.getPlayer()!.locationId }));
    const state = runtime.getState();
    const npc = [...state.characters.values()].find(c => c.kind === 'npc' && c.locationId === runtime.getPlayer()!.locationId)!;
    const event: GameEvent = { id: 'talk', timelineId: runtime.timelineId, turnId: 'talk', sourceActionId: 'talk', targetIds: [npc.id], type: 'CHARACTER_TALKED', actorId: runtime.getPlayer()!.id, seq: 1, occurredAt: state.worldTime, rulesetVersion: state.rulesetVersion, importance: 'A', payload: { characterId: npc.id, topic: '合作' } };
    expect(narrateLocally([event], state).dialogue[0].text).toContain('配合');
    const checked = verifyDialogueLines({ state, lines: [{ characterId: npc.id, text: '不行，我拒绝你的要求。' }], narration: '' });
    expect(checked.accepted[0].text).toBe('好，我配合你。');
  });
});
