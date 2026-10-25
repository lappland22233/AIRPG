import { test, expect } from "@playwright/test";

/**
 * 阶段 8 验收：游戏三栏界面可玩（离线本地叙事），子页面可用。
 */

test.describe("游戏主界面与子页面（离线本地叙事）", () => {
  test("进入冒险→执行行动→产生叙事→浏览子页面", async ({ page }) => {
    await page.goto("/");
    await page
      .locator(".template-card", { hasText: "灰鸦港的迷雾" })
      .getByRole("button", { name: "使用此模板" })
      .click();
    await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();

    // 返回首页并进入冒险
    await page.getByRole("link", { name: "首页" }).first().click();
    await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();

    // 三栏界面：行动面板与移动分组
    await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
    await expect(page.locator(".action-group", { hasText: "移动" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    await page.locator(".usage-trigger").hover();
    await expect(page.getByRole("heading", { name: "本世界 AI 用量" })).toBeVisible();

    // 休息：产生本地叙事（开场旁白在前，行动叙事在最后一条）
    await page.getByRole("button", { name: "休息", exact: true }).click();
    await expect(page.locator(".entry").first()).toBeVisible();
    await expect(page.locator(".entry").last()).toContainText("时间流逝");

    // 子页面：任务（顶栏目标 chip 的可访问名也含「任务」，须 exact 匹配左栏导航）
    await page.getByRole("link", { name: "任务", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: "任务日志" })).toBeVisible();

    // 从子页面返回冒险（顶部返回入口），再进入角色页
    const worldId = (await worldIdFromUrl(page)) || "";
    await page.getByRole("link", { name: "返回冒险" }).click();
    await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "角色" }).first().click();
    await expect(page.getByRole("heading", { name: "角色状态" })).toBeVisible();

    // 刷新后叙事与状态仍在（事件溯源 + 叙事历史持久化）
    await page.goto(`/game/${worldId}`);
    await expect(page.locator(".entry").last()).toContainText("时间流逝");
  });
});

async function worldIdFromUrl(page: import("@playwright/test").Page): Promise<string> {
  const url = page.url();
  const match = /\/game\/([^/]+)/.exec(url);
  return match ? match[1] : "";
}
