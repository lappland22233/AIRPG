import { test, expect } from "@playwright/test";

test("外链沙箱可启动且信任弹窗支持键盘操作", async ({ page }) => {
  await page.route("https://plugins.example.com/test.js*", route => route.fulfill({
    status: 200,
    headers: { "access-control-allow-origin": "*", "content-type": "application/javascript" },
    body: `export default { async setup(api) { await api.registerNarrativeHook({ id: "audit-hook", phase: "before_generate", handler: async () => ({}) }); } };`,
  }));
  await page.goto("/plugins");
  await page.locator("#plugin-host").fill("plugins.example.com");
  await page.getByRole("button", { name: "加入白名单" }).click();
  await page.locator("#plugin-manifest-json").fill(JSON.stringify({
    id: "test.sandbox", name: "沙箱测试", version: "1.0.0", engineRange: ">=0.1.0", schemaVersion: 1,
    entry: "https://plugins.example.com/test.js", permissions: ["narrativeHook:register"],
    extensionPoints: [{ kind: "narrativeHook", target: "audit-hook" }], saveData: "included",
  }));
  const trigger = page.getByRole("button", { name: "校验并准备安装" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "外链插件信任确认" });
  await expect(dialog.getByRole("button", { name: "取消" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "确认并安装" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await dialog.getByRole("button", { name: "确认并安装" }).click();
  const card = page.locator("article.plugin-card").filter({ hasText: "沙箱测试" });
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "启用" }).click();
  await expect(card.getByText("已启用")).toBeVisible({ timeout: 15000 });
  await card.locator("summary").click();
  await expect(card).toContainText("扩展点 1");
  await card.getByRole("button", { name: "停用" }).click();
  await expect(card.getByText("已停用")).toBeVisible();
});
