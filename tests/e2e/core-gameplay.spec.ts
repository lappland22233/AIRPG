import { expect, test } from "@playwright/test";

test("战斗规则、技能、刷新恢复与手动领取战利品", async ({ page }) => {
  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();
  await page.getByRole("button", { name: "战斗规则", exact: true }).click();
  await page.getByLabel("行动顺序").selectOption("alternating");
  await page.getByLabel("每个角色每回合行动点").fill("2");
  await page.getByLabel("启用致死伤害").uncheck();
  await page.getByLabel("战利品领取").selectOption("manual");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.locator(".toast")).toHaveText("世界已保存");
  await page.getByRole("button", { name: "技能", exact: true }).click();
  await expect(page.locator(".skill-editor", { hasText: "重击" }).getByLabel("开局学会（1 级）")).toBeChecked();
  await page.getByRole("link", { name: "首页" }).first().click();
  await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();
  await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();

  // 为确定性的浏览器测试准备一个带物品和货币的对手；随后刷新并经真实事件重放加载。
  const worldId = /\/game\/([^/]+)/.exec(page.url())![1];
  await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("worldloom");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const world = await new Promise<any>((resolve, reject) => {
      const request = db.transaction("worlds").objectStore("worlds").get(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    world.quests.find((quest: any) => quest.type === "main").timeoutTurns = 2;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("worlds", "readwrite");
      tx.objectStore("worlds").put(world);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("events", "readwrite");
      const store = tx.objectStore("events");
      const request = store.getAll();
      request.onsuccess = () => {
        const spawned = request.result.find((entry: any) => entry.type === "CHARACTER_SPAWNED" && entry.payload.character.name === "老盐");
        const potion = world.items.find((item: any) => item.name === "治疗药水");
        spawned.payload.character.hp = 1;
        spawned.payload.character.inventory = [{ itemId: potion.id, quantity: 1 }];
        spawned.payload.character.currencies = { [world.currencies[0].id]: 5 };
        store.put(spawned);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  }, worldId);
  await page.reload();
  await page.locator(".action-group", { hasText: "推荐行动" }).getByRole("button", { name: /接受任务/ }).first().click();
  await page.getByRole("link", { name: "任务", exact: true }).first().click();
  await expect(page.locator(".quest-main .quest-deadline").first()).toContainText("剩余 2 次探索行动");
  await page.getByRole("link", { name: "返回冒险" }).click();
  const movement = page.locator(".action-group", { hasText: "移动" });
  await movement.getByRole("button", { name: "港口码头" }).click();
  await page.getByRole("button", { name: "与 老盐 开战" }).click();
  await expect(page).toHaveURL(/\/combat$/);
  await expect(page.getByRole("status").filter({ hasText: "剩余行动点" })).toContainText("2 / 2");
  await page.getByRole("tab", { name: /技能/ }).click();
  const heal = page.locator(".skill-card", { hasText: "治疗术" });
  await heal.getByRole("button", { name: /施放/ }).click();
  await expect(page.getByRole("status").filter({ hasText: "剩余行动点" })).toContainText("1 / 2");
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: "剩余行动点" })).toContainText("1 / 2");

  for (let attempts = 0; attempts < 5 && !(await page.locator("#battle-title").textContent())?.includes("战斗胜利"); attempts++) {
    const previousEntries = await page.locator(".battle-log article").count();
    await page.locator(".attack-button").click();
    await expect.poll(async () =>
      (await page.locator("#battle-title").textContent())?.includes("战斗胜利") ||
      await page.locator(".battle-log article").count() > previousEntries,
    ).toBe(true);
  }
  await expect(page.locator("#battle-title")).toContainText("战斗胜利");
  const loot = page.getByRole("region", { name: "待领取战利品" });
  await expect(loot).toContainText("治疗药水");
  await loot.getByRole("checkbox", { name: /治疗药水/ }).check();
  await loot.getByRole("button", { name: "领取所选" }).click();
  await expect(loot).not.toContainText("治疗药水");
  await expect(loot).toContainText("金币");
  await loot.getByRole("button", { name: "稍后领取" }).click();
  await page.reload();
  await expect(loot).toContainText("金币");
  await loot.getByRole("button", { name: "全部领取" }).click();
  await expect(loot).toHaveCount(0);
  await page.getByRole("link", { name: "任务", exact: true }).first().click();
  await expect(page.locator(".quest-main .quest-deadline").first()).toContainText("剩余 1 次探索行动");
});
