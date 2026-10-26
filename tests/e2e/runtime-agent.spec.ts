import { test, expect } from "@playwright/test";

test("旧配置迁入 Agent，多轮工具查询后剧情与逐请求用量持久化", async ({ page }) => {
  const requests: Array<{ messages: Array<{ role: string; content: string; tool_call_id?: string }> }> = [];
  const narration = "旅者把门推开，鞋底碾过碎石。绳子挂在窗钩上，木板的一端翘了起来。铁扣撞上门框，门外的脚步停在台阶下。";
  let narrationStep = 0;
  await page.route("https://agent.example.test/v1/chat/completions", async route => {
    const body = route.request().postDataJSON(); requests.push(body);
    const system = body.messages.filter((m: { role: string }) => m.role === "system").map((m: { content: string }) => m.content).join("\n");
    const isNarration = system.includes("镜头叙述者");
    const toolOnly = isNarration && narrationStep++ === 0;
    const content = isNarration ? { narration, proposedEvents: [] }
      : system.includes("世界事实校验 Agent") ? { findings: [] }
      : system.includes("交谈行动规划 agent") ? { proposedEvents: [] }
      : system.includes("附近 NPC 的自主决策") ? { narration: "", proposedEvents: [] } : { lines: [] };
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
      choices: [{ message: toolOnly ? { content: null, tool_calls: [{ id: "browser-query", type: "function", function: { name: "search_entities", arguments: '{"kind":"item","limit":2}' } }] } : { content: JSON.stringify(content) }, finish_reason: toolOnly ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } },
    }) });
  });
  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await page.getByRole("link", { name: "首页" }).first().click();
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const open = indexedDB.open("worldloom"); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("aiConfigs", "readwrite");
      tx.objectStore("aiConfigs").put({ id: "browser-agent", providerName: "openai-compatible", apiBaseUrl: "https://agent.example.test/v1", apiKey: "sk-browser-test-only", apiKeyStorage: "local", modelName: "agent-browser",
        requestTimeoutMs: 5000, maxOutputTokens: 1000, temperature: 0.5, topP: 1, streaming: false, jsonMode: true, customHeaders: {}, extraParams: {}, narrativeMode: "combined",
        modelProfile: { id: "browser", providerId: "openai-compatible", modelName: "agent-browser", contextWindow: 32000, supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: true, currency: "USD" }, cacheConfig: { supportsCaching: "unknown" }, createdAt: 1, updatedAt: 1 });
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    }); db.close();
  });
  await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();
  await page.getByRole("button", { name: "休息", exact: true }).click();
  await expect(page.locator(".entry").last()).toContainText(narration);
  expect(requests.some(r => r.messages.some(m => m.role === "tool" && m.tool_call_id === "browser-query" && m.content.includes("items")))).toBe(true);
  await page.locator(".usage-trigger").hover();
  await expect(page.getByText("Agent 回合 / 平均请求数", { exact: true })).toBeVisible();
  await page.reload();
  await expect(page.locator(".entry").last()).toContainText(narration);
});
