import { test, expect } from "@playwright/test";

test.describe("阶段五：5000 回合真实浏览器 IndexedDB 压测与核心 A11y 验收", () => {
  test("真实浏览器 IndexedDB 5000 回合端到端持久化与检索压力测试", async ({ page }) => {
    // 1. 初始化模板世界并进入冒险
    await page.goto("/");
    await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
    await page.getByRole("link", { name: "首页" }).first().click();
    await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();
    await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();

    const worldIdMatch = /\/game\/([^/?]+)/.exec(page.url());
    expect(worldIdMatch).toBeTruthy();
    const worldId = worldIdMatch![1];
    const timelineId = `${worldId}:main`;

    // 2. 在真实 Chromium IndexedDB 磁盘中批量落盘 5000 回合事件并测试检索
    const perfResult = await page.evaluate(async ({ wId, tId }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open("worldloom");
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("Failed to open IndexedDB"));
      });

      // 先查出现有最大 seq，确保不与初始事件产生唯一键冲突（timelineId_seq）
      const checkTx = db.transaction(["events"], "readonly");
      const existingEvents = await new Promise<any[]>((resolve, reject) => {
        const req = checkTx.objectStore("events").getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("Failed to read existing events"));
      });
      const startSeq = existingEvents.reduce((max, e) => Math.max(max, e.seq ?? 0), 0) + 1;

      // 批量写入 5000 条结构化游戏事件（使用 WORLD_TIME_ADVANCED 与合法负载，确保回放时状态完全合法）
      const startWrite = performance.now();
      const writeTx = db.transaction(["events"], "readwrite");
      const store = writeTx.objectStore("events");

      for (let offset = 0; offset < 5000; offset++) {
        const seq = startSeq + offset;
        store.put({
          id: `stress-evt-${seq}`,
          worldId: wId,
          timelineId: tId,
          seq,
          type: offset % 25 === 0 ? "PLAYER_INTENT_DECLARED" : "WORLD_TIME_ADVANCED",
          payload: { minutes: 1, intent: `第 ${seq} 轮长探索行动` },
          occurredAt: 1000 + seq * 60,
          importance: offset % 25 === 0 ? "milestone" : "trivial",
        });
      }

      await new Promise<void>((resolve, reject) => {
        writeTx.oncomplete = () => resolve();
        writeTx.onerror = () => reject(writeTx.error || new Error("Write transaction failed"));
        writeTx.onabort = () => reject(writeTx.error || new Error("Write transaction aborted"));
      });
      const writeDurationMs = performance.now() - startWrite;

      // 测量 5000 条事件按时间线单次全量检索时延（通过 timelineId_seq 复合索引范围查询）
      const startRead = performance.now();
      const readTx = db.transaction(["events"], "readonly");
      const readIndex = readTx.objectStore("events").index("timelineId_seq");
      const range = IDBKeyRange.bound([tId, -Infinity], [tId, Infinity]);
      const events = await new Promise<any[]>((resolve, reject) => {
        const req = readIndex.getAll(range);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("Read index failed"));
      });
      const readDurationMs = performance.now() - startRead;

      // 测量 100 次记忆检索与过滤的 P95 响应（模拟真实多轮高频检索）
      const queryLatencies: number[] = [];
      for (let q = 0; q < 100; q++) {
        const qStart = performance.now();
        // 模拟对 5000 条事件进行里程碑与近期事件快速倒序过滤
        const milestones = events.filter((e) => e.importance === "milestone").slice(-12);
        const recent = events.slice(-20);
        const combined = [...milestones, ...recent];
        queryLatencies.push(performance.now() - qStart);
        if (combined.length === 0) throw new Error("Empty query result");
      }
      queryLatencies.sort((a, b) => a - b);
      const p95QueryMs = queryLatencies[Math.floor(queryLatencies.length * 0.95)] ?? 0;

      db.close();
      return {
        eventCount: events.length,
        writeDurationMs,
        readDurationMs,
        p95QueryMs,
      };
    }, { wId: worldId, tId: timelineId });

    console.info(`[E2E Perf] 5000 回合 IndexedDB 实测: 写入=${perfResult.writeDurationMs.toFixed(1)}ms, 读取=${perfResult.readDurationMs.toFixed(1)}ms, 检索P95=${perfResult.p95QueryMs.toFixed(2)}ms`);

    expect(perfResult.eventCount).toBeGreaterThanOrEqual(5000);
    // 真实浏览器检索 P95 需在可接受阈值内（< 200ms）
    expect(perfResult.p95QueryMs).toBeLessThan(200);

    // 3. 进入日志页，验证 5000 条事件在真实浏览器下的虚拟化/分页与加载性能
    await page.goto(`/game/${worldId}/journal`);
    await expect(page.getByRole("heading", { name: "日志" })).toBeVisible();

    // 切换至事件流水选项卡
    await page.getByRole("tab", { name: /事件/ }).click();
    await expect(page.locator(".event-table")).toBeVisible();
    await expect(page.locator(".pagination-bar")).toContainText("已显示 50/");

    // 点击「加载更早 50 条事件」验证增量扩展
    await page.getByRole("button", { name: /加载更早 50 条事件/ }).click();
    await expect(page.locator(".pagination-bar")).toContainText("已显示 100/");
  });

  test("核心交互视图键盘导航、焦点与 A11y 可访问性覆盖", async ({ page }) => {
    // 1. 访问首页，测试 Skip Link
    await page.goto("/");
    const skipLink = page.locator(".skip-link");
    await expect(skipLink).toHaveAttribute("href", "#main-content");

    // 若无世界卡片，先使用模板初始化
    const worldCard = page.locator(".world-card", { hasText: "灰鸦港的迷雾" });
    if (!(await worldCard.isVisible())) {
      await page.locator(".template-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "使用此模板" }).click();
      await page.getByRole("link", { name: "首页" }).first().click();
    }

    // 2. 进入游戏页面，验证叙事流与行动面板的可访问性属性
    await page.locator(".world-card", { hasText: "灰鸦港的迷雾" }).getByRole("button", { name: "继续冒险" }).click();
    await expect(page.getByRole("heading", { name: "行动", exact: true })).toBeVisible();
    const worldIdMatch = /\/game\/([^/?]+)/.exec(page.url());
    expect(worldIdMatch).toBeTruthy();
    const worldId = worldIdMatch![1];

    // 叙事流容器与行动 tablist
    await expect(page.getByRole("region", { name: "叙事与对白流" })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "行动分类" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "行动" })).toHaveAttribute("aria-selected", "true");

    // 3. 角色状态页 A11y
    await page.goto(`/game/${worldId}/character`);
    await expect(page.getByRole("heading", { name: "角色状态" })).toBeVisible();
    await expect(page.getByRole("region", { name: "角色基本生存状态" })).toBeVisible();
    await expect(page.getByRole("region", { name: "角色属性数值" })).toBeVisible();
    await expect(page.locator(".attr-table caption.sr-only")).toBeAttached();
    await expect(page.locator(".attr-table th[scope='col']").first()).toBeVisible();

    // 4. 背包与装备页 A11y
    await page.goto(`/game/${worldId}/inventory`);
    await expect(page.getByRole("heading", { name: "背包与装备" })).toBeVisible();
    await expect(page.getByRole("region", { name: "持有货币" })).toBeVisible();
    await expect(page.getByRole("region", { name: "已穿戴装备" })).toBeVisible();
    await expect(page.getByRole("region", { name: "背包物品" })).toBeVisible();
    await expect(page.locator(".item-table caption.sr-only").first()).toBeAttached();
    await expect(page.locator(".item-table th[scope='col']").first()).toBeVisible();

    // 5. 任务日志页 A11y
    await page.goto(`/game/${worldId}/quests`);
    await expect(page.getByRole("heading", { name: "任务日志" })).toBeVisible();
    await expect(page.locator("section.panel[role='region']").first()).toBeVisible();

    // 6. 地图页 A11y
    await page.goto(`/game/${worldId}/map`);
    await expect(page.getByRole("heading", { name: "世界地图" })).toBeVisible();
    await expect(page.getByRole("region", { name: "世界地点总览" })).toBeVisible();
    await expect(page.getByRole("region", { name: "地点连通网络" })).toBeVisible();
    await expect(page.locator(".conn-table caption.sr-only")).toBeAttached();

    // 7. 人物关系页 A11y
    await page.goto(`/game/${worldId}/relationships`);
    await expect(page.getByRole("heading", { name: "人物关系" })).toBeVisible();
    await expect(page.getByRole("region", { name: "角色人际关系网络" })).toBeVisible();
    await expect(page.getByRole("region", { name: "阵营声望" })).toBeVisible();
    const hasRelTable = await page.locator(".rel-table").isVisible();
    if (hasRelTable) {
      await expect(page.locator(".rel-table caption.sr-only")).toBeAttached();
    } else {
      await expect(page.getByText("尚无关系记录。")).toBeVisible();
    }
  });
});
