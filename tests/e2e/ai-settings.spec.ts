import { test, expect } from "@playwright/test";

/** 阶段 3：AI 配置界面真实可用（表单、密钥安全提示、保存、列表） */

test("AI 配置：新建 → 保存 → 列表显示", async ({ page }) => {
  await page.goto("/settings");
  await page.getByRole("link", { name: "打开 AI 配置" }).click();
  await expect(page.getByRole("heading", { name: "AI 服务与模型配置" })).toBeVisible();
  await expect(page.getByText("无法对使用者本人保密")).toBeVisible();

  await page.getByRole("button", { name: "新建配置" }).click();
  await expect(page.locator("#cfg-maxout")).toHaveValue("8192");
  await page.locator("#cfg-agent-maxRequests").fill("24");
  await page.locator("#cfg-agent-maxStepsPerAgent").fill("8");
  await page.locator("#cfg-agent-maxTotalTokens").fill("128000");
  await page.locator("#cfg-dialogue-speakers").fill("5");
  await page.locator("#cfg-dialogue-length").fill("600");
  await page.locator("#cfg-maxout-interaction").fill("12000");
  await page.locator("#cfg-maxout-dialogue").fill("5000");
  await page.locator("#cfg-provider").fill("openai-compatible");
  await page.locator("#cfg-model").fill("gpt-test-model");
  await page.locator("#cfg-base").fill("https://api.example.com/v1");
  await page.locator("#cfg-key").fill("sk-e2e-test-key-123456");
  await page.locator("#cfg-maxout-interaction").fill("0");
  await page.getByRole("button", { name: "保存配置" }).click();
  await expect(page.locator(".toast")).toContainText("任务输出 Token 上限必须留空或填写大于 0 的整数");
  await page.locator("#cfg-maxout-interaction").fill("12000");
  await page.getByRole("button", { name: "保存配置" }).click();
  await expect(page.locator(".toast")).toHaveText("AI 配置已保存");

  // 列表出现且密钥以掩码显示
  const row = page.locator(".config-table tbody tr", { hasText: "gpt-test-model" });
  await expect(row).toBeVisible();
  await expect(row).toContainText("sk-e…3456");
  await expect(row).not.toContainText("sk-e2e-test-key-123456");

  // 刷新后仍能编辑每个 Agent 的额度
  await page.reload();
  await row.getByRole("button", { name: "编辑" }).click();
  await expect(page.locator("#cfg-model")).toHaveValue("gpt-test-model");
  await expect(page.locator("#cfg-maxout")).toHaveValue("8192");
  await expect(page.locator("#cfg-agent-maxRequests")).toHaveValue("24");
  await expect(page.locator("#cfg-agent-maxStepsPerAgent")).toHaveValue("8");
  await expect(page.locator("#cfg-agent-maxTotalTokens")).toHaveValue("128000");
  await expect(page.locator("#cfg-dialogue-speakers")).toHaveValue("5");
  await expect(page.locator("#cfg-dialogue-length")).toHaveValue("600");
  await expect(page.locator("#cfg-maxout-interaction")).toHaveValue("12000");
  await expect(page.locator("#cfg-maxout-dialogue")).toHaveValue("5000");
  await page.locator("#cfg-maxout-dialogue").fill("");
  await expect(page.locator("#cfg-maxout-dialogue")).toHaveValue("");
  await page.getByRole("button", { name: "保存配置" }).click();
  await expect(page.locator("#cfg-maxout-dialogue")).toHaveCount(0);
  await page.reload();
  await row.getByRole("button", { name: "编辑" }).click();
  await expect(page.locator("#cfg-maxout-interaction")).toHaveValue("12000");
  await expect(page.locator("#cfg-maxout-dialogue")).toHaveValue("");
  await page.getByRole("button", { name: "取消" }).click();

  // 删除需确认
  await row.getByRole("button", { name: "删除" }).click();
  await expect(page.getByRole("dialog")).toContainText("删除配置");
  await page.getByRole("button", { name: "确认删除" }).click();
  await expect(page.locator(".toast")).toHaveText("配置已删除");
  await expect(page.getByText("尚无配置。点击\"新建配置\"添加第一个服务商。")).toBeVisible();
});
