/**
 * 记忆抽取输入：抽取器产出（由 memory:write 权限校验后进入 L3）。
 * 与 MemoryRecord 的区别：id/时间戳/默认值由引擎填充。
 */

import type { EntityId, EventId, Importance, TimelineId, WorldId } from "./common";
import type { FactKind } from "./memory";

export interface MemoryRecordInput {
  category: string;
  subjectIds: EntityId[];
  relatedEntityIds?: EntityId[];
  content: string;
  sourceEventIds: EventId[];
  confidence?: number;
  importance: number;
  importanceLevel: Importance;
  factKind?: FactKind;
  validFrom: number;
  validUntil?: number;
  tags?: string[];
}

export type { WorldId, TimelineId };
