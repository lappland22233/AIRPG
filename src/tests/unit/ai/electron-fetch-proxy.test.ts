import type { ProxyFetchRequest, ProxyFetchResponse, StreamEvent } from "../../../../electron/preload";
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
    vi.unstubAllGlobals();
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

    function mockStream() {
      let emit!: (event: StreamEvent) => void;
      let finish!: (result: ProxyFetchResponse) => void;
      const unsubscribe = vi.fn();
      const aiCancel = vi.fn().mockResolvedValue(undefined);
      const aiFetchStream = vi.fn((_request: ProxyFetchRequest) => new Promise<ProxyFetchResponse>((resolve) => { finish = resolve; }));
      const onStreamEvent = vi.fn((_id, listener: typeof emit) => {
        emit = listener;
        return unsubscribe;
      });
      vi.stubGlobal("window", { electronAPI: { aiCancel, aiFetchStream, onStreamEvent } });
      return { aiCancel, aiFetchStream, onStreamEvent, unsubscribe,
        emit: (event: StreamEvent) => emit(event), finish: (response: ProxyFetchResponse) => finish(response) };
    }

    const url = "https://api.example.com/v1/chat/completions";
    const init = { method: "POST", headers: {} };
    const start = { type: "start", status: 200, statusText: "OK", headers: { "content-type": "text/event-stream" } } as const;

    it("delivers the first streamed chunk before the main process completes the request", async () => {
      const mock = mockStream();
      const pending = proxyFetchStream(url, init);
      mock.emit(start);
      const response = await pending;
      expect(response.headers.get("content-type")).toBe("text/event-stream");
      const reader = response.body!.getReader();
      mock.emit({ type: "chunk", data: "data: first\n\n" });
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: first\n\n");
      expect(mock.unsubscribe).not.toHaveBeenCalled();

      mock.emit({ type: "end" });
      mock.finish({ ok: true, status: 200 });
      expect(await reader.read()).toEqual({ done: true, value: undefined });
      expect(mock.unsubscribe).toHaveBeenCalledOnce();
      expect(mock.aiCancel).not.toHaveBeenCalled();
    });

    it("cancels an unfinished non-streaming request and retains the timeout reason", async () => {
      const aiFetch = vi.fn((_request: ProxyFetchRequest) => new Promise(() => {}));
      const aiCancel = vi.fn().mockResolvedValue(undefined);
      vi.stubGlobal("window", { electronAPI: { aiFetch, aiCancel } });
      const controller = new AbortController();
      const pending = proxyFetch(url, { ...init, signal: controller.signal, timeoutMs: 100 });
      const reason = new DOMException("time budget", "TimeoutError");
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(aiCancel).toHaveBeenCalledWith(aiFetch.mock.calls[0][0].id);
    });

    it("rejects pre-aborted signals before registering a listener or sending IPC", async () => {
      const mock = mockStream();
      const aiFetch = vi.fn();
      Object.assign(window.electronAPI!, { aiFetch });
      const signal = AbortSignal.abort();
      await expect(proxyFetch(url, { ...init, signal })).rejects.toMatchObject({ name: "AbortError" });
      await expect(proxyFetchStream(url, { ...init, signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(aiFetch).not.toHaveBeenCalled();
      expect(mock.aiFetchStream).not.toHaveBeenCalled();
      expect(mock.onStreamEvent).not.toHaveBeenCalled();
      expect(mock.aiCancel).not.toHaveBeenCalled();
    });

    it("cancels a stream when the consumer stops reading", async () => {
      const mock = mockStream();
      const pending = proxyFetchStream(url, init);
      mock.emit(start);
      const response = await pending;
      await response.body!.cancel();
      expect(mock.aiCancel).toHaveBeenCalledWith(mock.aiFetchStream.mock.calls[0][0].id);
      expect(mock.unsubscribe).toHaveBeenCalledOnce();
      mock.finish({ ok: false, errorName: "AbortError" });
    });

    it("uses the signal reason to abort streaming and detaches its subscription", async () => {
      const mock = mockStream();
      const controller = new AbortController();
      const pending = proxyFetchStream(url, { ...init, signal: controller.signal });
      mock.emit(start);
      const response = await pending;
      controller.abort(new DOMException("time budget", "TimeoutError"));
      await expect(response.body!.getReader().read()).rejects.toMatchObject({ name: "TimeoutError" });
      expect(mock.aiCancel).toHaveBeenCalledOnce();
      expect(mock.unsubscribe).toHaveBeenCalledOnce();
      mock.finish({ ok: false, errorName: "AbortError" });
    });

    it("returns HTTP error text and removes streaming listeners without a start event", async () => {
      const mock = mockStream();
      const controller = new AbortController();
      const pending = proxyFetchStream(url, { ...init, signal: controller.signal });
      mock.finish({ ok: false, status: 429, body: "rate limited" });
      const response = await pending;
      expect(response.status).toBe(429);
      expect(await response.text()).toBe("rate limited");
      expect(mock.unsubscribe).toHaveBeenCalledOnce();
      controller.abort();
      expect(mock.aiCancel).not.toHaveBeenCalled();
    });

    it("propagates transport errors raised before headers and cleans up", async () => {
      const mock = mockStream();
      const pending = proxyFetchStream(url, init);
      mock.finish({ ok: false, error: "request timeout", errorName: "TimeoutError" });
      await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
      expect(mock.unsubscribe).toHaveBeenCalledOnce();
    });
  });
});
