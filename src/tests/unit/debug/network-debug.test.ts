import { afterEach, describe, expect, it, vi } from "vitest";
import { clearNetworkDebug, setNetworkDebugEnabled, useNetworkDebug } from "@/modules/debug/network-debug";

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for debug update");
}

afterEach(() => {
  setNetworkDebugEnabled(false);
  vi.unstubAllGlobals();
});

describe("network debug", () => {
  it("captures request and response without exposing credentials or changing the response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"ok":true,"echo":"secret-value-123"}', { headers: { "content-type": "application/json" } })));
    setNetworkDebugEnabled(true);
    const response = await fetch("https://example.test/api?key=url-secret", {
      method: "POST", headers: { Authorization: "Bearer secret-value-123", "x-custom": "custom-secret", "content-type": "application/json" },
      body: '{"api_key":"secret-value-123","message":"hello"}',
    });
    expect(await response.text()).toContain("secret-value-123");
    await until(() => useNetworkDebug().records[0]?.status === "success");
    const entry = useNetworkDebug().records[0];
    expect(entry.method).toBe("POST");
    expect(entry.statusCode).toBe(200);
    expect(entry.requestBody).toContain("hello");
    expect(JSON.stringify(entry)).not.toMatch(/secret-value-123|url-secret|custom-secret/);
  });

  it("redacts credentials split between streamed response chunks", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { headers: { "content-type": "text/event-stream" } })));
    setNetworkDebugEnabled(true);
    const response = await fetch("https://example.test", { headers: { Authorization: "Bearer custom-secret-value" } });
    controller.enqueue(new TextEncoder().encode("text custom-sec"));
    await until(() => Boolean(useNetworkDebug().records[0]?.responseBody));
    expect(useNetworkDebug().records[0].responseBody).not.toContain("custom-sec");
    controller.enqueue(new TextEncoder().encode("ret-value done"));
    controller.close();
    expect(await response.text()).toContain("custom-secret-value");
    await until(() => useNetworkDebug().records[0]?.status === "success");
    expect(useNetworkDebug().records[0].responseBody).not.toContain("custom-secret-value");
  });

  it("clears immediately and ignores late responses after disabling", async () => {
    let resolve!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { resolve = r; })));
    setNetworkDebugEnabled(true);
    const pending = fetch("https://example.test");
    expect(useNetworkDebug().records).toHaveLength(1);
    setNetworkDebugEnabled(false);
    resolve(new Response("late"));
    await pending;
    await new Promise((r) => setTimeout(r, 10));
    expect(useNetworkDebug().records).toHaveLength(0);
  });

  it("records errors and clears only in-memory records", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network failure"); }));
    setNetworkDebugEnabled(true);
    await expect(fetch("https://example.test")).rejects.toThrow("network failure");
    await until(() => useNetworkDebug().records[0]?.status === "error");
    expect(useNetworkDebug().records[0].error).toBe("network failure");
    clearNetworkDebug();
    expect(useNetworkDebug().records).toHaveLength(0);
  });

  it("captures XHR lifecycle and protects custom header credentials", () => {
    class FakeXhr extends EventTarget {
      readyState = 0;
      status = 0;
      responseType = "";
      responseText = "";
      open() { this.readyState = 1; }
      setRequestHeader() { /* browser would keep the header */ }
      send() { /* caller drives the simulated response */ }
      getAllResponseHeaders() { return "content-type: text/plain\r\n"; }
      respond(value: string) {
        this.status = 200; this.readyState = 3; this.responseText = value;
        this.dispatchEvent(new Event("progress"));
        this.readyState = 4; this.dispatchEvent(new Event("loadend"));
      }
    }
    vi.stubGlobal("XMLHttpRequest", FakeXhr);
    setNetworkDebugEnabled(true);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "https://example.test/path?token=secret-query");
    xhr.setRequestHeader("x-service-secret", "private-header");
    xhr.send("hello private-header");
    (xhr as unknown as FakeXhr).respond("result private-header");
    const entry = useNetworkDebug().records[0];
    expect(entry.status).toBe("success");
    expect(entry.requestBody).toContain("hello");
    expect(entry.responseBody).toContain("result");
    expect(JSON.stringify(entry)).not.toMatch(/private-header|secret-query/);
  });

  it("limits captured body while leaving the caller's response complete", async () => {
    const content = "x".repeat(1024 * 1024 + 20);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(content, { headers: { "content-type": "text/plain" } })));
    setNetworkDebugEnabled(true);
    const response = await fetch("https://example.test");
    expect((await response.text()).length).toBe(content.length);
    await until(() => useNetworkDebug().records[0]?.status === "success");
    expect(useNetworkDebug().records[0].responseBody?.length).toBe(1024 * 1024);
    expect(useNetworkDebug().records[0].truncated).toBe(true);
  });


  it("bounds records and identifies excess concurrent streaming bodies", async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controllers.push(controller); },
    }), { headers: { "content-type": "text/event-stream" } })));
    setNetworkDebugEnabled(true);
    for (let i = 0; i < 5; i++) await fetch(`https://example.test/${i}`);
    await until(() => Boolean(useNetworkDebug().records[4]?.responseBody));
    expect(useNetworkDebug().records[4].responseBody).toContain("并发");
    expect(useNetworkDebug().records[4].truncated).toBe(true);
    controllers.forEach((controller) => controller.close());
  });

  it("retains at most 200 records", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null)));
    setNetworkDebugEnabled(true);
    for (let i = 0; i < 205; i++) await fetch(`https://example.test/${i}`);
    expect(useNetworkDebug().records).toHaveLength(200);
    expect(useNetworkDebug().records[0].url).toContain("/5");
  });


  it("marks a stream read failure as a failed request", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start(c) { controller = c; } }))));
    setNetworkDebugEnabled(true);
    const response = await fetch("https://example.test/stream");
    controller.error(new Error("stream interrupted"));
    await expect(response.text()).rejects.toThrow();
    await until(() => useNetworkDebug().records[0]?.status === "error");
    expect(useNetworkDebug().records[0].responseBody).toContain("读取失败");
  });

  it("classifies cancellation without changing the caller rejection", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })));
    setNetworkDebugEnabled(true);
    const controller = new AbortController();
    const pending = fetch("https://example.test", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
    await until(() => useNetworkDebug().records[0]?.status === "aborted");
  });

});
