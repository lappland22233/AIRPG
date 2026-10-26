import { test, expect } from "@playwright/test";

test("右下角本地存储入口打开调用记录管理页", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: /本地存储/ }).click();
  await expect(page).toHaveURL(/\/storage$/);
  await expect(page.getByRole("heading", { name: "存储管理" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "世界调用记录" })).toBeVisible();
  await expect(page.getByText("20 MB", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("尚无 AI 调用记录")).toBeVisible();
});

test("调用记录可 gzip 导出并逐条删除", async ({ page }) => {
  await page.goto("/storage");
  await expect(page.getByRole("heading", { name: "存储管理" })).toBeVisible();
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("worldloom");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("requestLogs", "readwrite");
      tx.objectStore("requestLogs").put({
        id: "e2e-call-log", requestId: "e2e-call-log", worldId: "world-e2e", timelineId: "world-gen",
        providerId: "test", modelName: "test-model", promptVersion: "memory-manager-test", channel: "memory",
        usage: {}, durationMs: 12, status: "error", errorType: "invalid_json", errorMessageSanitized: "JSON 解析失败",
        retryCount: 0, createdAt: Date.now(), diagnostics: { prompt: [{ role: "user", content: "测试提示词" }], responseText: "坏 JSON", localParse: "JSON 解析失败" },
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
  await page.getByRole("button", { name: "刷新" }).click();
  await expect(page.getByText("世界生成", { exact: true })).toBeVisible();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "压缩导出全部" }).click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.json\.gz$/);

  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "删除 世界生成 的这条调用记录" }).click();
  await expect(page.getByText("尚无 AI 调用记录")).toBeVisible();
});

test("AI 配置可保存不同通道的思考强度与记忆自动管理", async ({ page }) => {
  await page.goto("/settings/ai");
  await page.getByRole("button", { name: "新建配置" }).click();
  await page.getByLabel("通用思考强度").selectOption("low");
  await page.getByLabel("旁白思考强度").selectOption("high");
  await page.getByLabel("对话思考强度").selectOption("low");
  await page.getByLabel("记忆管理思考强度").selectOption("medium");
  await page.getByLabel("按世界档位定期自动维护记忆").check();
  await page.getByRole("button", { name: "保存配置" }).click();

  await page.getByRole("button", { name: "编辑", exact: true }).click();
  await expect(page.getByLabel("通用思考强度")).toHaveValue("low");
  await expect(page.getByLabel("旁白思考强度")).toHaveValue("high");
  await expect(page.getByLabel("对话思考强度")).toHaveValue("low");
  await expect(page.getByLabel("记忆管理思考强度")).toHaveValue("medium");
  await expect(page.getByLabel("按世界档位定期自动维护记忆")).toBeChecked();
});
