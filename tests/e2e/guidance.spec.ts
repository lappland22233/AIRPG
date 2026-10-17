import { test, expect, type Page } from "@playwright/test";

/**
 * 阶段 10 验收：开局「目标感」——新游戏第一屏同时呈现开场旁白、当前目标卡、
 * 推荐行动按钮与分步教程引导卡；教程可推进、可跳过且跳过后不再出现；
 * 顶栏常驻目标摘要。
 */

async function enterGrayHarbor(page: Page): Promise<string> {
  await page.goto("/");
  await page
    .locator(".template-card", { hasText: "灰鸦港的迷雾" })
    .getByRole("button", { name: "使用此模板" })
    .click();
  await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();

  await page.getByRole("link", { name: "首页" }).first().click();
  await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();
  await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();

  const match = /\/game\/([^/]+)/.exec(page.url());
  return match ? match[1] : "";
}

test.describe("开局目标指示与新手教程", () => {
  test("新游戏第一屏同时呈现开场旁白、当前目标、推荐行动与教程卡", async ({ page }) => {
    await enterGrayHarbor(page);

    // 开场旁白：叙事流第一条（seq 最小，恒排最前）
    await expect(page.locator(".stream .entry").first()).toBeVisible();
    await expect(page.locator(".stream .entry").first()).toContainText("雾");

    // 当前目标卡（左栏常驻，含目标与「查看全部任务」入口）
    await expect(page.locator(".goal-card")).toBeVisible();
    await expect(page.locator(".goal-card")).toContainText("查看全部任务");

    // 推荐行动区（离线纯本地推导，按钮区非空）
    const recs = page.locator(".action-group", { hasText: "推荐行动" });
    await expect(recs).toBeVisible();
    await expect(recs.locator(".rec").first()).toBeVisible();

    // 分步教程引导卡：灰鸦港 4 步，从第 1 步开始
    await expect(page.locator(".tut")).toBeVisible();
    await expect(page.locator(".tut .chip")).toContainText("步骤 1/4");

    // 顶栏常驻目标摘要
    await expect(page.locator("a.goal-chip")).toBeVisible();
  });

  test("推荐行动可推进教程；跳过教程后不再出现（含刷新后）", async ({ page }) => {
    await enterGrayHarbor(page);
    await expect(page.locator(".tut .chip")).toContainText("步骤 1/4");

    // 第 1 步是「接下第一份委托」，点推荐行动区的接受任务按钮即自动推进
    // （主线与支线都会出「接受任务」推荐，取第一条）
    await page
      .locator(".action-group", { hasText: "推荐行动" })
      .getByRole("button", { name: /接受任务/ })
      .first()
      .click();
    await expect(page.locator(".tut .chip")).toContainText("步骤 2/4");

    // 跳过教程 → 卡片消失
    await page.getByRole("button", { name: "跳过教程" }).click();
    await expect(page.locator(".tut")).toHaveCount(0);

    // 刷新后仍不出现（localStorage 本地偏好）
    await page.reload();
    await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
    await expect(page.locator(".tut")).toHaveCount(0);
  });

  test("任务面板主线置顶、当前阶段高亮、目标可跳转", async ({ page }) => {
    await enterGrayHarbor(page);
    // 顶栏目标 chip 的可访问名也含「任务」，须 exact 匹配左栏 quick-nav 的「任务」
    await page.getByRole("link", { name: "任务", exact: true }).first().click();
    await expect(page.getByRole("heading", { name: "任务日志" })).toBeVisible();

    // 顶部目标卡 + 主线条目（accent 左边框 + 「主线」chip）
    await expect(page.locator(".goal-card")).toBeVisible();
    const main = page.locator(".quest-main").first();
    await expect(main).toBeVisible();
    await expect(main).toContainText("主线");

    // 阶段列表：当前阶段高亮
    await expect(main.locator(".stage-current")).toBeVisible();

    // 进度条
    await expect(main.locator(".stat-track")).toBeVisible();
  });
});
