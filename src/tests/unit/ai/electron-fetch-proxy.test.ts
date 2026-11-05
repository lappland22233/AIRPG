import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  isElectronEnvironment,
  proxyFetch,
  proxyFetchStream,
} from "@/modules/ai/electron-fetch-proxy";

describe("electron-fetch-proxy", () => {
  beforeEach(() => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {};
  });

  afterEach(() => {
    delete (globalThis as unknown as { window?: unknown }).window;
    vi.restoreAllMocks();
  });

  describe("环境探测", () => {
    it("window.electronAPI 为 undefined 时判定为浏览器环境", () => {
      delete (globalThis as unknown as { window?: { electronAPI?: unknown } }).window?.electronAPI;
      expect(isElectronEnvironment()).toBe(false);
    });

    it("window.electronAPI.isElectron 为 true 时判定为 Electron 环境", () => {
      (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = { isElectron: true };
      expect(isElectronEnvironment()).toBe(true);
    });
  });

  describe("浏览器原生降级", () => {
    beforeEach(() => {
      delete (globalThis as unknown as { window?: { electronAPI?: unknown } }).window?.electronAPI;
    });

    it("proxyFetch 在无 Electron 环境时回退原生 fetch", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("browser response", { status: 200 }));
      vi.stubGlobal("fetch", mockFetch);

      const res = await proxyFetch("https://api.example.com/v1/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: "hi" }),
      });

      expect(mockFetch).toHaveBeenCalledWith("https://api.example.com/v1/chat", expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
      }));
      expect(await res.text()).toBe("browser response");
    });

    it("proxyFetchStream 在无 Electron 环境时回退原生 fetch", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("stream response", { status: 200 }));
      vi.stubGlobal("fetch", mockFetch);

      const res = await proxyFetchStream("https://api.example.com/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });

      expect(mockFetch).toHaveBeenCalled();
      expect(await res.text()).toBe("stream response");
    });
  });

  describe("Electron IPC 转发", () => {
    it("proxyFetch 经 IPC 转发并返回标准兼容 Response 实例", async () => {
      const aiFetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ choices: [{ text: "electron output" }] }),
      });

      (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
        isElectron: true,
        aiFetch: aiFetchMock,
      };

      const res = await proxyFetch("https://api.llm.com/v1/chat", {
        method: "POST",
        headers: { Authorization: "Bearer test" },
        body: '{"test":1}',
      });

      expect(aiFetchMock).toHaveBeenCalledWith(expect.objectContaining({
        url: "https://api.llm.com/v1/chat",
        method: "POST",
        headers: { Authorization: "Bearer test" },
      }));
      expect(res.ok).toBe(true);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("electron output");
    });

    it("proxyFetchStream 通过 onStreamEvent 接收分片推流", async () => {
      let streamCallback: (event: { type: string; data?: string; error?: string }) => void = () => {};
      const onStreamEventMock = vi.fn((_id: string, cb) => {
        streamCallback = cb;
        return () => {};
      });

      const aiFetchStreamMock = vi.fn().mockImplementation(async () => {
        setTimeout(() => {
          streamCallback({ type: "chunk", data: "data: line1\n\n" });
          streamCallback({ type: "chunk", data: "data: line2\n\n" });
          streamCallback({ type: "end" });
        }, 10);
        return { ok: true, status: 200 };
      });

      (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
        isElectron: true,
        aiFetchStream: aiFetchStreamMock,
        onStreamEvent: onStreamEventMock,
        aiAbortStream: vi.fn(),
      };

      const res = await proxyFetchStream("https://api.llm.com/v1/stream", {
        method: "POST",
        headers: {},
      });

      expect(res.ok).toBe(true);
      const reader = res.body?.getReader();
      expect(reader).toBeDefined();

      const decoder = new TextDecoder();
      let text = "";
      while (true) {
        const { done, value } = await reader!.read();
        if (done) break;
        text += decoder.decode(value);
      }

      expect(text).toContain("data: line1\n\ndata: line2\n\n");
    });

    it("proxyFetchStream 在接收到 abort 信号时调用 aiAbortStream", async () => {
      const abortMock = vi.fn();
      (globalThis as unknown as { window: { electronAPI: unknown } }).window.electronAPI = {
        isElectron: true,
        aiFetchStream: vi.fn().mockResolvedValue({ ok: true, status: 200 }),
        onStreamEvent: vi.fn().mockReturnValue(() => {}),
        aiAbortStream: abortMock,
      };

      const controller = new AbortController();
      const res = await proxyFetchStream("https://api.llm.com/v1/stream", {
        method: "POST",
        headers: {},
        signal: controller.signal,
      });

      expect(res.ok).toBe(true);
      controller.abort();
      expect(abortMock).toHaveBeenCalled();
    });
  });
});
