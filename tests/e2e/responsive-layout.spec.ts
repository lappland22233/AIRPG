import { expect, test } from "@playwright/test";

test.describe("响应式自适应布局与多视口工作区切换", () => {
  test("桌面端 (>=960px) 三栏并排且隐藏移动分段器；移动端 (<960px) 展示分段器并支持一键切换工作区", async ({ page }) => {
    // 1. 桌面端测试
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/");
    await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
    await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();
    await page.getByRole("link", { name: "首页" }).first().click();
    await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();

    await expect(page.locator(".col-center")).toBeVisible();
    await expect(page.locator(".col-left")).toBeVisible();
    await expect(page.locator(".col-right")).toBeVisible();
    // 桌面端移动分段器隐藏
    await expect(page.locator(".mobile-segmented-control")).toBeHidden();

    // 2. 切换到移动端视口 (375x667)
    await page.setViewportSize({ width: 375, height: 667 });

    // 移动端分段器应可见
    const segmentedNav = page.locator(".mobile-segmented-control");
    await expect(segmentedNav).toBeVisible();

    // 默认处于剧情流标签页
    const streamBtn = segmentedNav.getByRole("tab", { name: /剧情流/ });
    const sceneBtn = segmentedNav.getByRole("tab", { name: /场景与状态/ });
    const actionBtn = segmentedNav.getByRole("tab", { name: /行动台/ });

    await expect(streamBtn).toHaveClass(/active/);
    await expect(page.locator(".col-center")).toBeVisible();
    await expect(page.locator(".col-left")).toHaveClass(/mobile-hidden/);
    await expect(page.locator(".col-right")).toHaveClass(/mobile-hidden/);

    // 切换到「场景与状态」
    await sceneBtn.click();
    await expect(sceneBtn).toHaveClass(/active/);
    await expect(page.locator(".col-left")).toBeVisible();
    await expect(page.locator(".col-center")).toHaveClass(/mobile-hidden/);
    await expect(page.locator(".col-right")).toHaveClass(/mobile-hidden/);

    // 切换到「行动台」
    await actionBtn.click();
    await expect(actionBtn).toHaveClass(/active/);
    await expect(page.locator(".col-right")).toBeVisible();
    await expect(page.locator(".col-center")).toHaveClass(/mobile-hidden/);
    await expect(page.locator(".col-left")).toHaveClass(/mobile-hidden/);
  });
});

