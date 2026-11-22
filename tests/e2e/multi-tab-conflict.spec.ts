import { expect, test } from "@playwright/test";

test("多标签同时行动时提示刷新，刷新后可继续", async ({ page, context }) => {
  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await page.getByRole("link", { name: "首页" }).first().click();
  await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();
  await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
  const second = await context.newPage();
  await second.goto(page.url());
  await expect(second.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "休息", exact: true }).click();
  await expect(page.locator(".entry").last()).toContainText("时间流逝");
  await second.getByRole("button", { name: "休息", exact: true }).click();
  await expect(second.locator(".error-text")).toContainText("请刷新页面重建运行时");
  await second.reload();
  await expect(second.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
  await second.getByRole("button", { name: "休息", exact: true }).click();
  await expect(second.locator(".entry").filter({ hasText: "时间流逝" })).toHaveCount(2);
});

test("另一标签清空存档后，旧会话不能写回世界事件", async ({ page, context }) => {
  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await page.getByRole("link", { name: "首页" }).first().click();
  await page.getByRole("button", { name: "继续冒险" }).click();
  await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
  const oldUrl = page.url();
  const stale = await context.newPage();
  await stale.goto(oldUrl);
  await expect(stale.getByRole("heading", { name: "行动", exact: true })).toBeVisible();

  await page.goto("/settings");
  await page.getByRole("button", { name: "清空本地数据" }).click();
  await page.getByRole("button", { name: "确认清空" }).click();
  await expect(page.locator(".toast")).toContainText("本地数据已清空");

  await stale.getByRole("button", { name: "休息", exact: true }).click();
  await expect(stale.locator(".error-text")).toContainText("请刷新页面重建运行时");
  await page.goto("/");
  await expect(page.locator(".world-card")).toHaveCount(0);
});
