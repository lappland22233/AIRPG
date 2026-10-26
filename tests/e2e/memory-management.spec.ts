import { test, expect } from "@playwright/test";

test("记忆页可以展开查看单条记忆的完整属性", async ({ page }) => {
  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();
  await page.getByRole("link", { name: "首页" }).first().click();
  await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();
  await expect(page).toHaveURL(/\/game\/[^/]+$/);
  // URL changes before the async new-game transaction completes. Seed only once ready.
  await expect(page.getByRole("button", { name: "休息", exact: true })).toBeEnabled();
  const worldId = /\/game\/([^/]+)/.exec(page.url())?.[1] ?? "";
  expect(worldId).not.toBe("");

  await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("worldloom");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(["memories", "requestLogs"], "readwrite");
      tx.objectStore("memories").put({
        id: "e2e-memory", worldId: id, timelineId: `${id}:main`, category: "promise", subjectIds: ["npc-1"],
        relatedEntityIds: ["quest-1"], content: "玩家答应护送商队穿过北方山口。", sourceEventIds: ["event-source-1"],
        confidence: 0.9, importance: 1, importanceLevel: "S", factKind: "certain", createdAt: Date.now(),
        validFrom: 12, validUntil: 20, status: "active", tags: ["承诺", "商队"],
      });
      tx.objectStore("requestLogs").put({
        id: "e2e-memory-parse-failure", requestId: "e2e-memory-parse-failure", worldId: id, timelineId: `${id}:main`,
        providerId: "test", modelName: "test-model", promptVersion: "memory-manager-v1", channel: "memory", usage: {}, durationMs: 5,
        status: "error", errorType: "invalid_json", errorMessageSanitized: "AI 返回的记忆整理结果不是有效 JSON", retryCount: 0, createdAt: Date.now(),
        diagnostics: { prompt: [{ role: "user", content: "整理这条记忆" }], responseText: "not-json", localParse: "JSON 解析失败：Unexpected token" },
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, worldId);

  await page.goto(`/game/${worldId}/memory`);
  await expect(page.getByRole("heading", { name: "全部记忆" })).toBeVisible();
  await page.getByRole("button", { name: /promise · 玩家答应护送商队/ }).click();
  await expect(page.getByRole("heading", { name: "promise · S 级" })).toBeVisible();
  await expect(page.getByText("event-source-1")).toBeVisible();
  await expect(page.getByText("npc-1", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "AI 记忆管理解析失败报告" })).toBeVisible();
  await expect(page.getByText(/JSON 解析失败：Unexpected token/)).toBeVisible();
  await page.getByText("模型原始响应", { exact: true }).click();
  await expect(page.getByText("not-json", { exact: true })).toBeVisible();
});
