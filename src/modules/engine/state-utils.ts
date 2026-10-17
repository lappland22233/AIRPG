/**
 * 状态查询工具（引擎侧共享）：把散落在 12 处的「找玩家角色」等内联表达式收敛为单一实现。
 *
 * 为什么需要：同一表达式在 turn-pipeline / ai / memory / narrative / relations / db 仓库
 * 各写一遍，写法各异（有的取第一个 kind === "player"，有的带前缀过滤），
 * 一旦语义调整（例如支持多玩家）就会漏改。
 */

import type { CharacterState } from "@/types/character";
import type { GameState } from "./game-state";

/** 玩家角色（当前引擎假定唯一；多发玩家时以 kind === "player" 的第一个为准） */
export function findPlayer(state: GameState): CharacterState | undefined {
  return findPlayerIn([...state.characters.values()]);
}

/** 从角色集合中找玩家（供没有完整 GameState 的调用方复用，如实体仓库的查询缓存） */
export function findPlayerIn(characters: Iterable<CharacterState>): CharacterState | undefined {
  for (const character of characters) {
    if (character.kind === "player") return character;
  }
  return undefined;
}
