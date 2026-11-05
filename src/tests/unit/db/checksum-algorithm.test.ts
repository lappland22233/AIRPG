/**
 * P1-5 摘要与稳定序列化回归测试。
 *
 * 覆盖：非有限数 / Date / Map / Set 的稳定编码（不同内容不得撞出同一摘要）、
 * 循环引用与未知类实例显式抛错、摘要算法标识与向后兼容、
 * 算法不同时校验降级为 warning 而非硬拒绝。
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  checksumOf,
  checksumTaggedOf,
  compareChecksums,
  digestText,
  fnv1a64Hex,
  inferChecksumAlgorithm,
  isChecksumObject,
  isStoredChecksum,
  normalizeChecksum,
  stableStringify,
  verifySnapshotChecksum,
} from "@/db/checksum";
import { fnv1a32Hex } from "@/utils/hash";
import { validateSaveFile } from "@/modules/save";
import { saveService } from "@/modules/save";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import type { SaveFile } from "@/types/save";

describe("stableStringify：不同内容不得撞出同一序列化结果", () => {
  it("NaN 与 null 不再撞摘要（修前 JSON.stringify(NaN) → null）", () => {
    expect(stableStringify({ hp: NaN })).not.toBe(stableStringify({ hp: null }));
    expect(stableStringify({ hp: NaN })).toBe('{"hp":{"$number":"NaN"}}');
    expect(stableStringify(NaN)).toBe('{"$number":"NaN"}');
  });

  it("±Infinity 各自独立编码，且与 NaN / 极大有限数区分", () => {
    const results = new Set([
      stableStringify(Infinity),
      stableStringify(-Infinity),
      stableStringify(NaN),
      stableStringify(Number.MAX_VALUE),
      stableStringify(null),
    ]);
    expect(results.size).toBe(5);
    expect(stableStringify(Infinity)).toBe('{"$number":"Infinity"}');
    expect(stableStringify(-Infinity)).toBe('{"$number":"-Infinity"}');
  });

  it("嵌套结构里的非有限数同样被编码", () => {
    expect(stableStringify({ stats: [NaN, 1, Infinity] })).toBe(
      '{"stats":[{"$number":"NaN"},1,{"$number":"Infinity"}]}',
    );
  });

  it("Date → {$date: iso}，与普通字符串/对象区分", () => {
    const iso = "2026-01-02T03:04:05.678Z";
    expect(stableStringify(new Date(iso))).toBe(`{"$date":"${iso}"}`);
    expect(stableStringify(new Date(iso))).not.toBe(stableStringify(iso));
    expect(stableStringify({ at: new Date(iso) })).not.toBe(stableStringify({ at: { $date: iso } }));
  });

  it("无效 Date 编码为 {$date:null}，不与任意有效日期撞摘要", () => {
    expect(stableStringify(new Date("不是日期"))).toBe('{"$date":null}');
  });

  it("普通对象里以 $ 开头的键被转义，不与类型标记撞摘要", () => {
    const iso = "2026-01-02T03:04:05.678Z";
    expect(stableStringify({ $date: iso })).toBe(`{"$$date":"${iso}"}`);
    expect(stableStringify({ $date: iso })).not.toBe(stableStringify(new Date(iso)));
    expect(stableStringify({ $map: [] })).not.toBe(stableStringify(new Map()));
    expect(stableStringify({ $set: [] })).not.toBe(stableStringify(new Set()));
    expect(stableStringify({ $number: "NaN" })).not.toBe(stableStringify(NaN));
    // 转义本身不得引入新的撞车：$$date 与 $date 必须可区分
    expect(stableStringify({ $date: 1 })).not.toBe(stableStringify({ $$date: 1 }));
    // 普通键不受影响
    expect(stableStringify({ a: 1, b: 2 })).toBe('{"a":1,"b":2}');
  });

  it("Map → {$map: 排序 entries}，插入顺序不影响结果", () => {
    const a = new Map<string, number>([["x", 1], ["y", 2]]);
    const b = new Map<string, number>([["y", 2], ["x", 1]]);
    expect(stableStringify(a)).toBe(stableStringify(b));
    expect(stableStringify(a)).not.toBe(stableStringify(new Map([["x", 1], ["y", 3]])));
  });

  it("Map 不与空对象 / 普通对象撞摘要（修前 JSON.stringify(new Map()) → '{}'）", () => {
    expect(stableStringify(new Map())).not.toBe(stableStringify({}));
    expect(stableStringify(new Map([["hp", 10]]))).not.toBe(stableStringify({ hp: 10 }));
  });

  it("Map 的键可以是对象，且键序无关", () => {
    const k1 = { id: "a" };
    const k2 = { id: "b" };
    const m1 = new Map<unknown, number>([[k1, 1], [k2, 2]]);
    const m2 = new Map<unknown, number>([[k2, 2], [k1, 1]]);
    expect(stableStringify(m1)).toBe(stableStringify(m2));
  });

  it("Set → {$set: 排序值}，插入顺序不影响结果", () => {
    expect(stableStringify(new Set(["b", "a", "c"]))).toBe(stableStringify(new Set(["c", "a", "b"])));
    expect(stableStringify(new Set(["a"]))).not.toBe(stableStringify(new Set(["a", "b"])));
  });

  it("Set 不与数组 / 空对象撞摘要", () => {
    expect(stableStringify(new Set(["a"]))).not.toBe(stableStringify(["a"]));
    expect(stableStringify(new Set())).not.toBe(stableStringify({}));
  });

  it("GameState 常见的 Map 字段能稳定序列化（角色表）", () => {
    const one = new Map([["c2", { hp: 5 }], ["c1", { hp: 3 }]]);
    const other = new Map([["c1", { hp: 3 }], ["c2", { hp: 5 }]]);
    expect(stableStringify({ characters: one })).toBe(stableStringify({ characters: other }));
  });

  it("对象键顺序不影响结果（既有行为保持）", () => {
    expect(stableStringify({ a: 1, b: 2 })).toBe(stableStringify({ b: 2, a: 1 }));
    expect(stableStringify({ a: { x: 1, y: 2 } })).toBe(stableStringify({ a: { y: 2, x: 1 } }));
  });

  it("数组顺序保留（顺序有意义，不得排序）", () => {
    expect(stableStringify([1, 2, 3])).not.toBe(stableStringify([3, 2, 1]));
  });

  it("Object.create(null) 的字典按普通对象处理（插件数据用）", () => {
    const dict = Object.create(null) as Record<string, unknown>;
    dict.b = 2;
    dict.a = 1;
    expect(stableStringify(dict)).toBe('{"a":1,"b":2}');
  });
});

describe("stableStringify：无法稳定序列化的输入必须抛错，不得静默降级", () => {
  it("循环引用抛错", () => {
    const node: Record<string, unknown> = { name: "root" };
    node.self = node;
    expect(() => stableStringify(node)).toThrow(/循环引用/);
  });

  it("深层循环引用抛错", () => {
    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = { parent: a };
    a.child = b;
    b.cycle = a;
    expect(() => stableStringify(a)).toThrow(/循环引用/);
  });

  it("数组内循环引用抛错", () => {
    const list: unknown[] = [1];
    list.push(list);
    expect(() => stableStringify(list)).toThrow(/循环引用/);
  });

  it("兄弟节点共享同一对象（DAG）是合法的，不抛错", () => {
    const shared = { hp: 3 };
    expect(() => stableStringify({ left: shared, right: shared, list: [shared, shared] })).not.toThrow();
  });

  it("未知类实例抛错（字段布局不可预期）", () => {
    class CustomThing {
      constructor(public value = 1) {}
    }
    expect(() => stableStringify(new CustomThing())).toThrow(/不支持的类实例 CustomThing/);
    expect(() => stableStringify({ nested: new CustomThing() })).toThrow(/不支持的类实例/);
  });

  it("strictClass: false 时退化为按键排序的普通对象（仅非安全场景用）", () => {
    class CustomThing {
      constructor(public value = 1) {}
    }
    expect(stableStringify(new CustomThing(), { strictClass: false })).toBe('{"value":1}');
  });
});

describe("摘要算法标识（P1-5）", () => {
  it("digestText / checksumTaggedOf 返回 { alg, value }", async () => {
    const tagged = await digestText("hello");
    expect(tagged.alg).toBe("sha256");
    expect(tagged.value).toMatch(/^[0-9a-f]{64}$/);

    const objectTagged = await checksumTaggedOf({ a: 1 });
    expect(isChecksumObject(objectTagged)).toBe(true);
    expect(objectTagged.alg).toBe("sha256");
  });

  it("checksumOf 返回裸值，与 checksumTaggedOf 的 value 一致（引擎侧 === 比较点）", async () => {
    const value = { characters: new Map([["a", { hp: NaN }]]) };
    expect(await checksumOf(value)).toBe((await checksumTaggedOf(value)).value);
  });

  it("fnv1a64Hex 由 utils/hash 的 fnv1a32 组合而来，16 位十六进制", () => {
    const hex = fnv1a64Hex("hello");
    expect(hex).toMatch(/^[0-9a-f]{16}$/);
    expect(hex).toBe(`${fnv1a32Hex("hello")}${fnv1a32Hex("5:hello")}`);
    expect(fnv1a64Hex("hello")).not.toBe(fnv1a64Hex("hellp"));
  });

  it("inferChecksumAlgorithm 识别新旧形态", () => {
    expect(inferChecksumAlgorithm(`${"0".repeat(16)}${"1".repeat(48)}`)).toBe("sha256");
    expect(inferChecksumAlgorithm("0123456789abcdef")).toBe("fnv64");
    expect(inferChecksumAlgorithm("0123456789abcdef-fnv1a")).toBe("fnv64");
    // 无法判定时按 sha256 处理（与既有裸字符串比较口径一致）
    expect(inferChecksumAlgorithm("随便什么")).toBe("sha256");
  });

  it("normalizeChecksum 向后兼容旧的纯字符串格式", () => {
    expect(normalizeChecksum("0123456789abcdef")).toEqual({ alg: "fnv64", value: "0123456789abcdef" });
    expect(normalizeChecksum({ alg: "sha256", value: "abc" })).toEqual({ alg: "sha256", value: "abc" });
    expect(normalizeChecksum("")).toBeUndefined();
    expect(normalizeChecksum(undefined)).toBeUndefined();
    expect(normalizeChecksum({ alg: "md5", value: "abc" })).toBeUndefined();
    expect(isStoredChecksum("abc")).toBe(true);
    expect(isStoredChecksum({ alg: "fnv64", value: "abc" })).toBe(true);
    expect(isStoredChecksum(42)).toBe(false);
  });

  it("compareChecksums 区分「值不匹配」与「算法不同」", async () => {
    const actual = await digestText("内容");
    expect(compareChecksums(actual, actual)).toEqual({
      matches: true,
      algorithmMismatch: false,
      actualAlgorithm: "sha256",
      storedAlgorithm: "sha256",
    });
    expect(compareChecksums(actual, { ...actual, value: "另一串" }).matches).toBe(false);
    expect(compareChecksums(actual, { ...actual, value: "另一串" }).algorithmMismatch).toBe(false);

    const cross = compareChecksums(actual, { alg: "fnv64", value: "0123456789abcdef-fnv1a" });
    expect(cross.algorithmMismatch).toBe(true);
    expect(cross.matches).toBe(false);
    expect(cross.storedAlgorithm).toBe("fnv64");
    expect(cross.actualAlgorithm).toBe("sha256");
  });

  it("verifySnapshotChecksum：算法不同 → 不可验证而非损坏", async () => {
    const value = { hp: 3 };
    const actual = await checksumOf(value);
    expect(verifySnapshotChecksum(actual, actual)).toEqual({ valid: true, unverifiable: false });
    expect(verifySnapshotChecksum(actual, "被篡改的摘要")).toEqual({ valid: false, unverifiable: false });
    expect(verifySnapshotChecksum(actual, actual, "fnv64")).toEqual({ valid: false, unverifiable: true });
    expect(verifySnapshotChecksum(actual, "0123456789abcdef-fnv1a")).toEqual({ valid: false, unverifiable: true });
  });
});

describe("存档校验：算法不同降级为 warning", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  async function buildSaveJson(): Promise<string> {
    const world = testWorld();
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, {
      name: "旅行者",
      startLocationId: world.locations[0].id,
      startingGold: 100,
    });
    await runtime.submit({ type: "rest", actorId: runtime.getPlayer()!.id, parameters: { hours: 1 } });
    return saveService.exportSaveJson(world.id, runtime.timelineId);
  }

  it("导出的 checksum 是带算法标识的对象", async () => {
    const save = JSON.parse(await buildSaveJson()) as SaveFile;
    expect(isChecksumObject(save.checksum)).toBe(true);
    expect((save.checksum as { alg: string }).alg).toBe("sha256");
  });

  it("归档摘要算法与当前环境不同 → warning 且校验仍通过（其余结构校验生效）", async () => {
    const save = JSON.parse(await buildSaveJson()) as SaveFile;
    // 模拟降级环境（无 crypto.subtle）导出的存档
    save.checksum = { alg: "fnv64", value: `${fnv1a64Hex("降级环境")}-fnv1a` };

    const outcome = await validateSaveFile(JSON.stringify(save));
    expect(outcome.validation.ok).toBe(true);
    expect(outcome.validation.errors).toEqual([]);
    expect(outcome.validation.warnings.join("；")).toMatch(/摘要算法为 fnv64/);
  });

  it("旧的纯字符串 sha256 摘要仍被接受（向后兼容）", async () => {
    const json = await buildSaveJson();
    const save = JSON.parse(json) as SaveFile;
    const tagged = save.checksum as { alg: string; value: string };
    save.checksum = tagged.value; // 退回旧格式

    const outcome = await validateSaveFile(JSON.stringify(save));
    expect(outcome.validation.errors).toEqual([]);
    expect(outcome.validation.warnings.join("；")).not.toMatch(/摘要算法/);
  });

  it("同算法下值不匹配仍是硬错误（不能被算法分支掩盖）", async () => {
    const save = JSON.parse(await buildSaveJson()) as SaveFile;
    save.checksum = { alg: "sha256", value: "f".repeat(64) };

    const outcome = await validateSaveFile(JSON.stringify(save));
    expect(outcome.validation.ok).toBe(false);
    expect(outcome.validation.errors.join("；")).toMatch(/校验摘要不匹配/);
  });

  it("checksum 类型非法（既非字符串也非对象）→ 硬错误", async () => {
    const save = JSON.parse(await buildSaveJson()) as SaveFile;
    (save as unknown as Record<string, unknown>).checksum = 42;

    const outcome = await validateSaveFile(JSON.stringify(save));
    expect(outcome.validation.ok).toBe(false);
    expect(outcome.validation.errors.join("；")).toMatch(/checksum/);
  });
});
