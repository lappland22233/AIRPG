import { test, expect } from "@playwright/test";

/**
 * 阶段 1 验收：无需 AI 即可创建世界、保存、关闭网页、重新打开并恢复数据。
 * 覆盖：模板创建 → 编辑保存 → 刷新持久化 → 导出 → 导入。
 */

test.describe("世界创建与本地持久化", () => {
  test("模板创建世界，编辑后刷新页面数据仍在", async ({ page }) => {
    // 1. 打开首页，显示空状态
    await page.goto("/");
    await expect(page.getByRole("heading", { name: "开启一段属于你的冒险" })).toBeVisible();
    await expect(page.getByText("还没有任何世界。")).toBeVisible();

    // 2. 从模板创建《灰鸦港的迷雾》
    await page
      .locator(".template-card", { hasText: "灰鸦港的迷雾" })
      .getByRole("button", { name: "使用此模板" })
      .click();

    // 3. 进入编辑器，标题正确
    await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();

    // 4. 修改世界名称并保存
    const nameInput = page.locator("#world-name");
    await nameInput.fill("灰鸦港的迷雾·测试");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.locator(".toast")).toHaveText("世界已保存");
    await expect(page.locator(".editor-title .chip")).toHaveText("已保存");

    // 5. 校验面板：启动检查通过
    await page.getByRole("button", { name: "校验" }).click();
    await expect(page.getByText("启动检查通过")).toBeVisible();

    // 6. 返回首页，世界卡片出现
    await page.getByRole("link", { name: "首页" }).first().click();
    await expect(page.locator(".world-card", { hasText: "灰鸦港的迷雾·测试" })).toBeVisible();

    // 7. 刷新页面（模拟关闭浏览器后重开），数据从 IndexedDB 恢复
    await page.reload();
    await expect(page.locator(".world-card", { hasText: "灰鸦港的迷雾·测试" })).toBeVisible();

    // 8. 再次进入编辑器，修改已持久化
    await page.locator(".world-card", { hasText: "灰鸦港的迷雾·测试" }).getByRole("button", { name: "编辑" }).click();
    await expect(page.locator("#world-name")).toHaveValue("灰鸦港的迷雾·测试");
  });

  test("导出世界 JSON 后可重新导入", async ({ page }) => {
    await page.goto("/");

    // 创建第二个世界（自由创建）
    await page.getByRole("button", { name: "自由创建世界" }).click();
    await expect(page.locator("#world-name")).toHaveValue("未命名世界");
    await page.locator("#world-name").fill("导入导出测试世界");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.locator(".toast")).toHaveText("世界已保存");

    // 导出（先注册下载监听，再点击——下载事件在点击期间同步触发）
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出 JSON" }).click();
    const download = await downloadPromise;
    const path = await download.path();
    expect(path).toBeTruthy();

    // 回到首页删除该世界
    await page.getByRole("link", { name: "首页" }).first().click();
    await page
      .locator(".world-card", { hasText: "导入导出测试世界" })
      .getByRole("button", { name: "删除" })
      .click();
    await page.getByRole("button", { name: "确认删除" }).click();
    await expect(page.getByText("还没有任何世界。")).toBeVisible();

    // 通过文件输入导入（使用下载的文件）
    await page.locator('input[type="file"]').setInputFiles(path!);
    await expect(page.locator(".toast")).toHaveText(/已导入世界/);
    await expect(page.locator(".world-card", { hasText: "导入导出测试世界" })).toBeVisible();

    // 刷新后导入的世界仍在
    await page.reload();
    await expect(page.locator(".world-card", { hasText: "导入导出测试世界" })).toBeVisible();
  });

  test("未保存编辑受保护，批量导出的世界包可导入", async ({ page }) => {
    await page.goto("/");
    await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
    await expect(page.locator(".editor-title .chip")).toHaveText("已保存");
    await page.getByRole("button", { name: "NPC 名册" }).click();
    await expect(page.locator(".editor-title .chip")).toHaveText("已保存");
    await page.getByRole("button", { name: "基本", exact: true }).click();
    await page.locator("#world-name").fill("尚未保存的名字");
    page.once("dialog", (dialog) => dialog.dismiss());
    await page.getByTitle("返回首页").click();
    await expect(page.locator("#world-name")).toHaveValue("尚未保存的名字");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.locator(".editor-title .chip")).toHaveText("已保存");
    await page.getByTitle("返回首页").click();
    await page.getByRole("link", { name: "设置", exact: true }).first().click();
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出全部世界" }).click();
    const download = await downloadPromise;
    await page.getByRole("link", { name: "首页", exact: true }).first().click();
    await page.locator('input[type="file"]').setInputFiles((await download.path())!);
    await expect(page.locator(".toast")).toContainText("已导入世界");
    await expect(page.locator(".world-card", { hasText: "尚未保存的名字" })).toHaveCount(2);
  });
});
