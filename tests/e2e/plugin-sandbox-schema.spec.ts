import { expect, test, type Page } from "@playwright/test";

interface StoredPluginRecord {
  worldId: string;
  key: string;
  value: unknown;
  dataSchemaVersion: number;
}

async function pluginRecords(page: Page, pluginId: string): Promise<StoredPluginRecord[]> {
  return page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opened = indexedDB.open("worldloom");
      opened.onsuccess = () => resolve(opened.result);
      opened.onerror = () => reject(opened.error);
    });
    try {
      return await new Promise<StoredPluginRecord[]>((resolve, reject) => {
        const read = db.transaction("pluginData", "readonly").objectStore("pluginData").index("pluginId").getAll(id);
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
    } finally {
      db.close();
    }
  }, pluginId);
}

test("沙箱新版初始化失败保留旧版，重试后写入当前世界的数据 schema 版本", async ({ page }) => {
  const id = "test.sandbox-data-schema";
  const name = "沙箱版本测试";
  const entry = "https://plugins.example.com/schema-probe.js";
  const requestedVersions: string[] = [];
  let failNewSetup = true;

  await page.route(`${entry}*`, (route) => {
    const version = new URL(route.request().url()).searchParams.get("worldloom_version");
    requestedVersions.push(version ?? "");
    const setup = version === "2.0.0"
      ? `await api.storage.set("counter", { count: 2 }); ${failNewSetup ? 'throw new Error("模拟新版初始化失败");' : ""}`
      : "";
    return route.fulfill({
      status: 200,
      headers: { "access-control-allow-origin": "*", "content-type": "application/javascript", "cache-control": "no-store" },
      body: `export default { manifest: ${JSON.stringify({ id, version })}, async setup(api) { ${setup} } };`,
    });
  });

  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await page.getByRole("button", { name: "保存并进入世界" }).click();
  await expect(page.locator(".stream-head")).toBeVisible();
  const worldId = decodeURIComponent(new URL(page.url()).pathname.split("/")[2]);

  await page.getByRole("link", { name: "扩展", exact: true }).first().click();
  await page.locator("#plugin-host").fill("plugins.example.com");
  await page.getByRole("button", { name: "加入白名单" }).click();

  async function install(version: string, dataSchemaVersion: number): Promise<void> {
    await page.locator("#plugin-manifest-json").fill(JSON.stringify({
      id, name, entry, version, dataSchemaVersion,
      engineRange: ">=0.1.0", schemaVersion: 1,
      permissions: ["storage:namespaced"], extensionPoints: [], saveData: "included",
    }));
    await page.getByRole("button", { name: "校验并准备安装" }).click();
    const dialog = page.getByRole("dialog", { name: "外链插件信任确认" });
    await dialog.getByRole("button", { name: "确认并安装" }).click();
    await expect(dialog).toBeHidden();
  }

  await install("1.0.0", 1);
  const card = page.locator("article.plugin-card").filter({ hasText: name });
  await card.getByRole("button", { name: "启用", exact: true }).click();
  await expect(card.getByText("已启用", { exact: true })).toBeVisible();
  expect(await pluginRecords(page, id)).toEqual([]);

  await install("2.0.0", 2);
  await expect(page.locator(".toast-error")).toContainText("模拟新版初始化失败");
  await expect(card.getByText("v1.0.0", { exact: true })).toBeVisible();
  await expect(card.getByText("已启用", { exact: true })).toBeVisible();
  expect(await pluginRecords(page, id)).toEqual([]);

  failNewSetup = false;
  await install("2.0.0", 2);
  await expect(card.getByText("v2.0.0", { exact: true })).toBeVisible();
  await expect(card.getByText("已启用", { exact: true })).toBeVisible();
  expect(requestedVersions).toContain("1.0.0");
  expect(requestedVersions.filter((version) => version === "2.0.0")).toHaveLength(2);
  expect(await pluginRecords(page, id)).toEqual([
    expect.objectContaining({ worldId, key: "counter", value: { count: 2 }, dataSchemaVersion: 2 }),
  ]);
});
