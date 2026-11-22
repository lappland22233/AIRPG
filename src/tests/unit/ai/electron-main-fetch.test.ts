import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const { handlers, fetch, appMock } = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => unknown>(),
  fetch: vi.fn<typeof globalThis.fetch>(),
  appMock: { contents: undefined as EventEmitter | undefined },
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
  app: {
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    on: () => {},
  },
  BrowserWindow: class {
    webContents = Object.assign(new EventEmitter(), { id: 1, setWindowOpenHandler() {} });
    constructor() { appMock.contents = this.webContents; }
    once() {}
    async loadFile() {}
    async loadURL() {}
  },
  ipcMain: { handle: (name: string, handler: (event: unknown, payload: unknown) => unknown) => handlers.set(name, handler) },
  session: { defaultSession: { webRequest: { onHeadersReceived() {} } } },
  safeStorage: {},
  shell: {},
  net: { fetch },
  };
});

import "../../../../electron/main";

function makeSender(id = 1) {
  const contents = id === 1 ? appMock.contents! : new EventEmitter();
  const frame = { processId: 1, routingId: 2, isDestroyed: () => false, send: vi.fn(),
    url: new URL("../../../../dist/index.html", import.meta.url).href };
  const sender = Object.assign(contents, { id, mainFrame: frame });
  return { sender, senderFrame: frame };
}

const request = { id: "test-request", url: "https://example.com/", method: "POST", headers: {} };

describe("Electron main AI proxy", () => {
  afterEach(() => { fetch.mockReset(); });

  it("cancels the actual main process non-streaming fetch for the requesting frame only", async () => {
    const event = makeSender();
    fetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }));
    const pending = handlers.get("ai:fetch")!(event, request);
    const signal = fetch.mock.calls[0][1]?.signal;
    handlers.get("ai:cancel")!(makeSender(2), request.id);
    expect(signal?.aborted).toBe(false);
    handlers.get("ai:cancel")!(event, request.id);

    expect(signal?.aborted).toBe(true);
    await expect(pending).resolves.toMatchObject({ ok: false, errorName: "AbortError" });
    expect(event.sender.listenerCount("destroyed")).toBe(0);
  });

  it("rejects requests from application subframes", async () => {
    const event = makeSender();
    const childFrame = { ...event.senderFrame, routingId: 5 };
    await expect(handlers.get("ai:fetch")!({ ...event, senderFrame: childFrame }, request)).resolves.toMatchObject({ ok: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("times out the main request even without a cancellation from the renderer", async () => {
    const event = makeSender();
    fetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
    }));
    await expect(handlers.get("ai:fetch")!(event, { ...request, timeoutMs: 5 })).resolves.toMatchObject({
      ok: false, errorName: "TimeoutError",
    });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(event.sender.listenerCount("render-process-gone")).toBe(0);
  });

  it("sends headers and a chunk before stream completion, and releases the reader after cancellation", async () => {
    const event = makeSender();
    let stopped = false;
    fetch.mockImplementation(async (_url, init) => {
      const signal = init!.signal!;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: first\n\n"));
          signal.addEventListener("abort", () => {
            stopped = true;
            controller.error(signal.reason);
          }, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } });
    });
    const pending = handlers.get("ai:fetchStream")!(event, request);
    await vi.waitFor(() => expect(event.senderFrame.send.mock.calls.map(([, data]) => data.type)).toEqual(["start", "chunk"]));
    handlers.get("ai:cancel")!(event, request.id);
    await expect(pending).resolves.toMatchObject({ ok: false, errorName: "AbortError" });
    expect(stopped).toBe(true);
    expect(event.senderFrame.send.mock.calls.at(-1)?.[1]).toMatchObject({ type: "error", errorName: "AbortError" });
    expect(event.sender.listenerCount("destroyed")).toBe(0);
  });
});
