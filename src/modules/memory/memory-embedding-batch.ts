/**
 * 记忆向量批量补算服务：支持断点恢复、进度反馈、单批次容错与用户中断。
 */

import type { AiConfig, MemoryRecord } from "@/types";
import { modelNameForTask } from "@/modules/ai/ai-config-resolver";
import { createEmbeddings } from "@/modules/ai/embedding-service";
import { memoriesRepository } from "@/db/repositories/memories-repository";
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

    try {
      const result = await createEmbeddings({
        config,
        texts: batch.map((m) => m.content.slice(0, 8000)),
        worldId: batch[0].worldId,
        timelineId: batch[0].timelineId,
        signal,
      });

      const updates: MemoryRecord[] = [];
      for (let i = 0; i < batch.length; i++) {
        const latest = await memoriesRepository.get(batch[i].id);
        if (latest) {
          updates.push({
            ...latest,
            embedding: result.vectors[i],
            embeddingModelName: result.modelName,
          });
        }
      }

      if (updates.length > 0) {
        await memoriesRepository.putMany(updates);
        for (const memory of updates) {
          memoryService.index.add(memory);
        }
        succeeded += updates.length;
      }
    } catch (err) {
      failed += batch.length;
      errors.push(`第 ${b + 1} 批次补算失败: ${(err as Error).message}`);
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

