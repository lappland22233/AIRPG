import { test, expect } from "@playwright/test";

test("AI 快捷建世界位于独立工作区", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "AI 快捷建世界" }).click();
  await expect(page).toHaveURL(/\/worlds\/generate$/);
  await expect(page.getByRole("heading", { name: "AI 快捷创建世界" })).toBeVisible();
  await expect(page.getByLabel("世界设定")).toBeVisible();
  await expect(page.locator(".forge-guide")).toBeVisible();
});
