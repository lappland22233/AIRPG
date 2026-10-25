/**
 * 兼容层：旧 `style-guard` 入口。
 *
 * 2026-10-20 起清洗与复核按通道拆分：
 * - 旁白：`narration-guard.ts`（`cleanNarration` / `verifyNarration`）
 * - 对白：`dialogue-guard.ts`（`cleanDialogueLines` / `verifyDialogueLines`）
 *
 * 保留此文件是为了不打断既有 import；新代码请直接用上面的模块。
 */

export {
  cleanNarration as sanitizeNarration,
  detectVagueness,
  verifyNarration,
  type NarrationIssue,
  type NarrationVerification,
  type VaguenessVerdict,
} from "./narration-guard";
