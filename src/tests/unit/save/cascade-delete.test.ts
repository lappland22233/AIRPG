import { describe, expect, it, vi, beforeEach } from "vitest";
import { purgeWorldCascade } from "@/modules/save/cascade-delete-service";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";

vi.mock("@/db/repositories/worlds-repository", () => ({
  worldsRepository: { delete: vi.fn() },
}));

vi.mock("@/db/repositories/timelines-repository", () => ({
  timelinesRepository: {
    byWorld: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

vi.mock("@/db/repositories/events-repository", () => ({
  eventsRepository: {
    byTimeline: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

vi.mock("@/db/repositories/snapshots-repository", () => ({
  snapshotsRepository: {
    byTimeline: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

vi.mock("@/db/repositories/memories-repository", () => ({
  memoriesRepository: {
    byTimeline: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

vi.mock("@/db/repositories/narrative-history-repository", () => ({
  narrativeHistoryRepository: {
    byTimeline: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

vi.mock("@/db/repositories/ai-proposals-repository", () => ({
  aiProposalsRepository: {
    byTimeline: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

vi.mock("@/db/repositories/request-logs-repository", () => ({
  requestLogsRepository: {
    recent: vi.fn(),
    deleteMany: vi.fn(),
  },
}));

describe("cascade-delete-service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("无关联时间线时级联删除世界定义与日志", async () => {
    vi.mocked(timelinesRepository.byWorld).mockResolvedValueOnce([]);
    vi.mocked(requestLogsRepository.recent).mockResolvedValueOnce([
      { id: "log-1" } as any,
    ]);

    const report = await purgeWorldCascade("world-1");

    expect(report.worldId).toBe("world-1");
    expect(report.timelinesDeleted).toBe(0);
    expect(report.requestLogsDeleted).toBe(1);
    expect(worldsRepository.delete).toHaveBeenCalledWith("world-1");
    expect(requestLogsRepository.deleteMany).toHaveBeenCalledWith(["log-1"]);
  });

  it("完整级联删除关联的时间线、事件、快照、记忆、提议与叙事", async () => {
    vi.mocked(timelinesRepository.byWorld).mockResolvedValueOnce([
      { id: "world-1:main", worldId: "world-1" } as any,
    ]);
    vi.mocked(eventsRepository.byTimeline).mockResolvedValueOnce([
      { id: "e-1" } as any,
      { id: "e-2" } as any,
    ]);
    vi.mocked(snapshotsRepository.byTimeline).mockResolvedValueOnce([
      { id: "s-1" } as any,
    ]);
    vi.mocked(memoriesRepository.byTimeline).mockResolvedValueOnce([
      { id: "m-1" } as any,
    ]);
    vi.mocked(narrativeHistoryRepository.byTimeline).mockResolvedValueOnce([
      { id: "n-1" } as any,
    ]);
    vi.mocked(aiProposalsRepository.byTimeline).mockResolvedValueOnce([
      { id: "p-1" } as any,
    ]);
    vi.mocked(requestLogsRepository.recent).mockResolvedValueOnce([]);

    const report = await purgeWorldCascade("world-1");

    expect(report.timelinesDeleted).toBe(1);
    expect(report.eventsDeleted).toBe(2);
    expect(report.snapshotsDeleted).toBe(1);
    expect(report.memoriesDeleted).toBe(1);
    expect(report.narrativesDeleted).toBe(1);
    expect(report.proposalsDeleted).toBe(1);

    expect(eventsRepository.deleteMany).toHaveBeenCalledWith(["e-1", "e-2"]);
    expect(snapshotsRepository.deleteMany).toHaveBeenCalledWith(["s-1"]);
    expect(memoriesRepository.deleteMany).toHaveBeenCalledWith(["m-1"]);
    expect(narrativeHistoryRepository.deleteMany).toHaveBeenCalledWith(["n-1"]);
    expect(aiProposalsRepository.deleteMany).toHaveBeenCalledWith(["p-1"]);
    expect(timelinesRepository.deleteMany).toHaveBeenCalledWith(["world-1:main"]);
    expect(worldsRepository.delete).toHaveBeenCalledWith("world-1");
  });
});

