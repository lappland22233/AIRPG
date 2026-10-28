import { expect, test, type Page } from "@playwright/test";

async function createHarbor(page: Page): Promise<void> {
  await page.goto("/");
  await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
  await expect(page.getByRole("heading", { name: "灰鸦港的迷雾" })).toBeVisible();
}

async function continueAdventure(page: Page): Promise<void> {
  await page.getByRole("link", { name: "首页" }).first().click();
  await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();
  await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
}

async function eventPayloads(page: Page, eventType: string): Promise<Array<Record<string, unknown>>> {
  return page.evaluate(async (type) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("worldloom");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const events = await new Promise<Array<{ type: string; payload: Record<string, unknown> }>>((resolve, reject) => {
        const request = db.transaction("events").objectStore("events").getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return events.filter((event) => event.type === type).map((event) => event.payload);
    } finally { db.close(); }
  }, eventType);
}

test("技能配置、训练和对同地点 NPC 施放在刷新后仍有效", async ({ page }) => {
  await createHarbor(page);
  await page.getByRole("button", { name: "技能", exact: true }).click();
  const editor = page.locator(".skill-editor", { hasText: "治疗术" });
  await editor.getByRole("combobox", { name: "目标", exact: true }).selectOption("any");
  await editor.getByLabel("允许自由学习和逐级提升（无资源消耗，每次消耗一次行动）").check();
  await editor.getByRole("combobox", { name: "效果类型" }).selectOption("addStatus");
  await editor.getByLabel("状态标识").fill("e2e-friendly-mark");
  await editor.getByLabel("持续行动次数").fill("3");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.locator(".toast")).toHaveText("世界已保存");
  await continueAdventure(page);
  await page.locator(".action-group", { hasText: "移动" }).getByRole("button", { name: "港口码头" }).click();
  await page.getByRole("link", { name: "角色", exact: true }).first().click();
  await page.getByRole("button", { name: "提升 治疗术" }).click();
  const skill = page.locator(".skill-card", { hasText: "治疗术" });
  await expect(skill).toContainText("Lv2");
  const target = skill.getByRole("combobox", { name: "目标", exact: true });
  const npcId = await target.locator("option", { hasText: "老盐" }).getAttribute("value");
  expect(npcId).toBeTruthy();
  await target.selectOption(npcId!);
  await skill.getByRole("button", { name: "使用技能" }).click();
  await expect.poll(async () => (await eventPayloads(page, "STATUS_EFFECT_ADDED")).some((payload) => payload.characterId === npcId && payload.effectId === "e2e-friendly-mark")).toBe(true);
  await page.reload();
  await expect(page.locator(".skill-card", { hasText: "治疗术" })).toContainText("Lv2");
  expect((await eventPayloads(page, "STATUS_EFFECT_ADDED")).some((payload) => payload.characterId === npcId && payload.effectId === "e2e-friendly-mark")).toBe(true);
});

test("点到为止的比试可选择战术且不会杀死对手或产生战利品", async ({ page }) => {
  await createHarbor(page);
  await continueAdventure(page);
  const enemyId = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("worldloom");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<string>((resolve, reject) => {
        const tx = db.transaction("events", "readwrite");
        const store = tx.objectStore("events");
        const request = store.getAll();
        let id = "";
        request.onsuccess = () => {
          const spawn = request.result.find((event: any) => event.type === "CHARACTER_SPAWNED" && event.payload.character.name === "老盐");
          if (!spawn) { tx.abort(); return; }
          spawn.payload.character.hp = 1;
          id = spawn.payload.character.id;
          store.put(spawn);
        };
        tx.oncomplete = () => resolve(id);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("未找到测试对手"));
      });
    } finally { db.close(); }
  });
  await page.reload();
  await page.locator(".action-group", { hasText: "移动" }).getByRole("button", { name: "港口码头" }).click();
  await page.getByLabel("交锋性质").selectOption("sparring");
  await page.getByRole("button", { name: "与 老盐 开战" }).click();
  await expect(page).toHaveURL(/\/combat$/);
  await expect(page.getByText("点到为止的比试")).toBeVisible();
  await expect(page.getByRole("button", { name: /精确攻击/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /强力攻击/ })).toBeVisible();
  for (let attempts = 0; attempts < 8 && !(await page.locator("#battle-title").textContent())?.includes("战斗胜利"); attempts++) {
    const count = (await eventPayloads(page, "COMBAT_ACTION_TAKEN")).length;
    // The event can commit just before Vue displays the terminal result.
    // If the button disappears during that transition, verify the result instead.
    try {
      await page.locator(".attack-button").click({ timeout: 2_000 });
    } catch (error) {
      if (!(await page.locator("#battle-title").textContent())?.includes("战斗胜利")) throw error;
      break;
    }
    await expect.poll(async () => (await page.locator("#battle-title").textContent())?.includes("战斗胜利") || (await eventPayloads(page, "COMBAT_ACTION_TAKEN")).length > count).toBe(true);
  }
  await expect(page.locator("#battle-title")).toContainText("战斗胜利");
  await expect(page.getByRole("region", { name: "待领取战利品" })).toHaveCount(0);
  expect((await eventPayloads(page, "CHARACTER_DIED")).some((payload) => payload.characterId === enemyId)).toBe(false);
  await page.reload();
  await expect(page.locator("#battle-title")).toContainText("战斗胜利");
  await expect(page.getByText("点到为止的比试")).toBeVisible();
});

test("私人小场所只带受邀者进入，刷新恢复后可返回原地点", async ({ page }) => {
  await createHarbor(page);
  await continueAdventure(page);
  await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("worldloom");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("events", "readwrite");
        const store = tx.objectStore("events");
        const request = store.getAll();
        request.onsuccess = () => {
          const fisherman = request.result.find((event: any) => event.type === "CHARACTER_SPAWNED" && event.payload.character.name === "老盐");
          const witness = request.result.find((event: any) => event.type === "CHARACTER_SPAWNED" && event.payload.character.name === "雾祷者·伊兰");
          if (!fisherman || !witness) { tx.abort(); return; }
          witness.payload.character.locationId = fisherman.payload.character.locationId;
          store.put(witness);
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("未找到测试人物"));
      });
    } finally { db.close(); }
  });
  await page.reload();
  await page.locator(".action-group", { hasText: "移动" }).getByRole("button", { name: "港口码头" }).click();
  const target = page.getByLabel("自由行动目标（可选）");
  await expect(target.locator("option", { hasText: "老盐" })).toHaveCount(1);
  await expect(target.locator("option", { hasText: "雾祷者·伊兰" })).toHaveCount(1);
  await target.selectOption({ label: "老盐" });
  await page.getByLabel("一起去附近的场所").fill("码头旁的安静小屋");
  await page.getByRole("button", { name: "确认单独前往" }).click();
  await expect(page.getByRole("heading", { name: "码头旁的安静小屋" })).toBeVisible();
  await expect(target.locator("option", { hasText: "老盐" })).toHaveCount(1);
  await expect(target.locator("option", { hasText: "雾祷者·伊兰" })).toHaveCount(0);
  expect((await eventPayloads(page, "PRIVATE_SCENE_ENTERED")).some((payload) => payload.name === "码头旁的安静小屋")).toBe(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "码头旁的安静小屋" })).toBeVisible();
  await expect(target.locator("option", { hasText: "雾祷者·伊兰" })).toHaveCount(0);
  await page.locator(".action-group", { hasText: "移动" }).getByRole("button", { name: "港口码头" }).click();
  await expect(page.getByRole("heading", { name: "港口码头" })).toBeVisible();
  await expect(target.locator("option", { hasText: "雾祷者·伊兰" })).toHaveCount(1);
});
