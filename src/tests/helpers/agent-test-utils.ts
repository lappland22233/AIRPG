import { vi } from "vitest";
import type { AiConfig } from "@/types";
export function agentConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return { id: "agent-test", providerName: "openai-compatible", apiBaseUrl: "https://example.test/v1", modelName: "agent-test",
    apiKeyStorage: "memory", requestTimeoutMs: 5000, maxOutputTokens: 1000, temperature: 0.5, topP: 1,
    streaming: false, jsonMode: true, customHeaders: {}, extraParams: {}, modelProfile: {
      id: "agent-test", providerId: "openai-compatible", modelName: "agent-test", contextWindow: 32000,
      supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: true, currency: "USD" },
    cacheConfig: { supportsCaching: "unknown" }, createdAt: 1, updatedAt: 1, ...overrides };
}
export function response(content: unknown, toolCalls?: unknown[], usage: unknown = { prompt_tokens: 100, completion_tokens: 20 }): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: content === null ? null : typeof content === "string" ? content : JSON.stringify(content), tool_calls: toolCalls }, finish_reason: toolCalls ? "tool_calls" : "stop" }], usage }), { status: 200 });
}
export function channelOf(messages: Array<{ role: string; content: string }>): string {
  const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n");
  return system.includes("世界事实校验 Agent") ? "validation" : system.includes("附近 NPC 的自主决策") ? "npcAgency"
    : system.includes("镜头叙述者") ? "narration" : system.includes("交谈行动规划 agent") ? "interaction" : "dialogue";
}
/** Use one story fixture while respecting each agent's actual output contract. */
export function stubAgentStory(story: Record<string, unknown>, usage?: unknown) {
  return vi.fn(async (_url: unknown, init?: RequestInit) => {
    const messages = JSON.parse(String(init?.body)).messages;
    const channel = channelOf(messages);
    const userMessage = messages.find((message: { role: string }) => message.role === "user");
    const characterId = channel === "dialogue" && userMessage ? JSON.parse(userMessage.content).data?.voices?.[0]?.id : undefined;
    const forCharacter = (value: unknown): unknown => Array.isArray(value) ? value.filter(item => !characterId || item.characterId === characterId) : value;
    const payload = channel === "validation" ? { findings: [] }
      : channel === "npcAgency" ? { narration: "", proposedEvents: [] }
      : channel === "dialogue" ? { lines: forCharacter(story.dialogue ?? []), favorDelta: forCharacter(story.favorDelta), suggestedChoices: story.suggestedChoices }
      : channel === "interaction" ? { proposedEvents: story.proposedEvents ?? [], suggestedChoices: story.suggestedChoices }
      : { narration: story.narration, proposedEvents: [], continuityNotes: story.continuityNotes };
    return response(payload, undefined, usage);
  });
}
