/**
 * world 模块出口。
 */

export {
  WORLD_SCHEMA_VERSION,
  DEFAULT_ATTRIBUTES,
  createDefaultRuleset,
  createDefaultNarrativeConfig,
  createDefaultMemoryConfig,
  createDefaultContextBudget,
  createEmptyWorld,
} from "./world-schema";
export { validateWorld, checkWorldLaunchable, checkFormulaSyntax } from "./world-validator";
export type { ValidationIssue, ValidationResult } from "./world-validator";
export { BUILTIN_TEMPLATES, findTemplate, listTemplates, registerWorldTemplate, unregisterWorldTemplate } from "./world-templates";
export { serializeWorld, parseWorldJson } from "./world-serializer";
export type { ParseWorldResult } from "./world-serializer";
