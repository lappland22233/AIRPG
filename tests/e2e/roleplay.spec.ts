import { expect, test } from "@playwright/test";

test("纯角色扮演续写、刷新并返回规则冒险", async ({ page }) => {
  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();
  await page.getByRole("link", { name: "首页", exact: true }).first().click();
  await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("link", { name: "纯角色扮演" }).click();

  await expect(page.getByRole("heading", { name: "纯角色扮演" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "冒险导航" })).toHaveCount(0);
  const message = "我把湿透的信放在桌上。";
  await page.getByRole("textbox", { name: "你的对白或行动" }).fill(message);
  await page.getByRole("button", { name: "发送" }).click();
  await expect(page.locator(".entry").last()).toContainText(message);
  await expect(page.locator(".entry").last().locator(".narration")).not.toBeEmpty();

  await page.reload();
  await expect(page.locator(".entry").last()).toContainText(message);
  await page.getByRole("link", { name: "前往规则冒险" }).click();
  await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
  await expect(page.locator(".entry").filter({ hasText: message })).toHaveCount(0);
  await page.getByRole("button", { name: "休息", exact: true }).click();
  await expect(page.locator(".entry").last()).toContainText("时间流逝");
});
