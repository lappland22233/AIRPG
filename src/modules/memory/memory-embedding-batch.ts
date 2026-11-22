/**
 * 记忆向量批量补算服务：支持断点恢复、进度反馈、单批次容错与用户中断。
 */

import type { AiConfig, MemoryRecord } from "@/types";
import { modelNameForTask } from "@/modules/ai/ai-config-resolver";
import { createEmbeddings } from "@/modules/ai/embedding-service";
import { memoriesRepository } from "@/db/repositories/memories-repository";
// 延迟引用：只在函数体内使用，避免循环依赖问题
import { memoryService } from "@/modules/memory/memory-service";

export interface BatchEmbeddingProgress {
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  currentBatch: number;
  totalBatches: number;
}

export interface BatchEmbeddingResult {
  total: number;
  succeeded: number;
  failed: number;
  errors: string[];
}

/** 共享的单批次嵌入逻辑：统一 pending 判定、vectors.length 校验、try/catch 降级、scope 安全 */
export async function embedBatch(options: {
  batch: MemoryRecord[];
  config: AiConfig;
  signal?: AbortSignal;
  turnId?: string;
  /** 持久化成功后的回调（用于安全入索引，避免循环依赖） */
  onPersisted?: (memories: MemoryRecord[]) => void;
}): Promise<{ updates: MemoryRecord[]; error?: string }> {
  const { batch, config, signal, turnId, onPersisted } = options;
  if (batch.length === 0) return { updates: [] };
  try {
    const result = await createEmbeddings({
      config,
      texts: batch.map((m) => m.content.slice(0, 8000)),
      worldId: batch[0].worldId,
      timelineId: batch[0].timelineId,
      turnId,
      signal,
    });
    // vectors.length 校验：返回向量数必须与输入文本数一致
    if (result.vectors.length !== batch.length) {
      return { updates: [], error: `向量数不匹配：期望 ${batch.length}，实际 ${result.vectors.length}` };
    }
    signal?.throwIfAborted();
    const vectors = batch.map((original, index) => ({ id: original.id, original, embedding: result.vectors[index] }));
    const updates = await memoriesRepository.updateExisting(vectors, (latest, update) => {
      const { original, embedding } = update;
      if (signal?.aborted || latest.worldId !== original.worldId || latest.timelineId !== original.timelineId ||
        latest.content !== original.content || latest.embeddingModelName !== original.embeddingModelName) return;
      return { ...latest, embedding, embeddingModelName: result.modelName };
    });
    if (updates.length > 0 && onPersisted) {
      try {
        onPersisted(updates);
      } catch (indexErr) {
        console.warn("[worldloom] 嵌入批次入索引失败（已落库）：", (indexErr as Error).message);
      }
    }
    return { updates };
  } catch (err) {
    return { updates: [], error: (err as Error).message };
  }
}

export async function batchEmbedMemories(options: {
  memories: MemoryRecord[];
  config: AiConfig;
  batchSize?: number;
  signal?: AbortSignal;
  onProgress?: (progress: BatchEmbeddingProgress) => void;
}): Promise<BatchEmbeddingResult> {
  const { memories, config, batchSize = 32, signal, onProgress } = options;
  const modelName = modelNameForTask(config, "embedding");

  // 待补算记忆：缺失向量、向量为空或模型不一致
  const pending = memories.filter(
    (m) => m.embeddingModelName !== modelName || !Array.isArray(m.embedding) || m.embedding.length === 0,
  );

  const total = pending.length;
  if (total === 0) {
    return { total: 0, succeeded: 0, failed: 0, errors: [] };
  }

  const totalBatches = Math.ceil(total / batchSize);
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  const errors: string[] = [];

  for (let b = 0; b < totalBatches; b++) {
    if (signal?.aborted) {
      errors.push("操作已被用户中断");
      break;
    }

    const start = b * batchSize;
    const batch = pending.slice(start, start + batchSize);
    const result = await embedBatch({
      batch,
      config,
      signal,
      onPersisted: (memories) => {
        for (const memory of memories) memoryService.indexUpdateEmbedding(memory);
      },
    });

    if (result.error) {
      failed += batch.length;
      errors.push(`第 ${b + 1} 批次补算失败: ${result.error}`);
    } else {
      succeeded += result.updates.length;
    }

    processed += batch.length;
    onProgress?.({
      total,
      processed,
      succeeded,
      failed,
      currentBatch: b + 1,
      totalBatches,
    });
  }

  return { total, succeeded, failed, errors };
}

