/**
 * 兼容层：旧的单次提示词入口。
 *
 * 2026-10-20 起叙事提示词按通道拆分：
 * - `prompts/narration-prompt.ts`：旁白（默认通道）
 * - `prompts/dialogue-prompt.ts`：对白（默认通道）
 * - `prompts/combined-prompt.ts`：单次模式（`narrativeMode = "combined"`）
 *
 * 这里只做转发，保留旧导出给单次模式、插件与既有测试使用。
 */

export type { BuiltPrompt, PromptMessage } from "./prompts/shared";
export {
  buildStateSceneText,
  promptLocationList,
} from "./prompts/shared";
export {
  COMBINED_PROMPT_VERSION as PROMPT_VERSION,
  COMBINED_PROMPT_VERSION,
  buildCombinedOutputConstraintText as buildOutputConstraintText,
  buildCombinedPrompt as buildPrompt,
  buildCombinedStablePrefixMessage as buildStablePrefixMessage,
} from "./prompts/combined-prompt";
