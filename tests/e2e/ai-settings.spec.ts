import { test, expect } from "@playwright/test";

/** 阶段 3：AI 配置界面真实可用（表单、密钥安全提示、保存、列表） */

test("AI 配置：新建 → 保存 → 列表显示", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("link", { name: "打开 AI 配置" }).click();
  await expect(page.getByRole("heading", { name: "AI 服务与模型配置" })).toBeVisible();
  await expect(page.getByText("无法对使用者本人保密")).toBeVisible();

  await page.getByRole("button", { name: "新建配置" }).click();
  await page.locator("#cfg-provider").fill("openai-compatible");
  await page.locator("#cfg-model").fill("gpt-test-model");
  await page.locator("#cfg-base").fill("https://api.example.com/v1");
  await page.locator("#cfg-key").fill("sk-e2e-test-key-123456");
  await page.getByRole("button", { name: "保存配置" }).click();
  await expect(page.locator(".toast")).toHaveText("AI 配置已保存");

  // 列表出现且密钥以掩码显示
  const row = page.locator(".config-table tbody tr", { hasText: "gpt-test-model" });
  await expect(row).toBeVisible();
  await expect(row).toContainText("sk-e…3456");
  await expect(row).not.toContainText("sk-e2e-test-key-123456");

  // 编辑回显
  await row.getByRole("button", { name: "编辑" }).click();
  await expect(page.locator("#cfg-model")).toHaveValue("gpt-test-model");
  await page.getByRole("button", { name: "取消" }).click();

  // 删除需确认
  await row.getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("dialog")).toContainText("删除配置");
  await page.getByRole("button", { name: "确认删除" }).click();
  await expect(page.locator(".toast")).toHaveText("配置已删除");
  await expect(page.getByText("尚无配置。点击\"新建配置\"添加第一个服务商。")).toBeVisible();
});
