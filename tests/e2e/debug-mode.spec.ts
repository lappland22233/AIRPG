import { expect, test, type Page } from "@playwright/test";

async function countTimelines(page: Page): Promise<number> {
  return page.evaluate(() => new Promise<number>((resolve, reject) => {
    const open = indexedDB.open("worldloom");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = db.transaction("timelines", "readonly").objectStore("timelines").count();
      request.onerror = () => reject(request.error);
      request.onsuccess = () => { resolve(request.result); db.close(); };
    };
  }));
}

test("调试模式实时显示请求，关闭或刷新即清除", async ({ page }) => {
  await page.route("**/debug-probe", route => route.fulfill({ contentType: "application/json", body: '{"answer":"live response"}' }));
  await page.goto("/debug");
  await page.getByRole("button", { name: "实时网络请求" }).click();
  const enabled = page.getByRole("checkbox", { name: "开启实时 Debug 模式" });
  await expect(enabled).not.toBeChecked();
  await enabled.check();
  await page.evaluate(async () => {
    const response = await fetch("/debug-probe", { method: "POST", headers: { Authorization: "Bearer very-secret-value", "Content-Type": "application/json" }, body: '{"message":"hello"}' });
    if (!(await response.text()).includes("live response")) throw new Error("response changed");
  });
  const record = page.locator(".network-record").filter({ hasText: "/debug-probe" });
  await expect(record).toBeVisible();
  await expect(record).toContainText("success");
  await record.locator("summary").click();
  await expect(record).toContainText("live response");
  await expect(record).toContainText("hello");
  await expect(record).not.toContainText("very-secret-value");
  await enabled.uncheck();
  await expect(page.locator(".network-record")).toHaveCount(0);
  await enabled.check();
  await page.reload();
  await expect(page.getByRole("checkbox", { name: "开启实时 Debug 模式" })).not.toBeChecked();
});

test("查看世界调试信息不会创建存档", async ({ page }) => {
  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();
  const before = await countTimelines(page);
  await page.goto("/debug");
  await expect(page.getByLabel("调试世界")).not.toHaveValue("");
  await page.getByRole("button", { name: "刷新" }).click();
  await expect(page.getByText("时间线", { exact: true })).toBeVisible();
  expect(await countTimelines(page)).toBe(before);
});
