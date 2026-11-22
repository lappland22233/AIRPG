/** Electron AI 请求经主进程代理，Web 继续使用原生 fetch。 */
import type { ElectronBridge, ProxyFetchRequest, ProxyFetchResponse } from "../../../electron/preload";

interface ProxyFetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

let requestCounter = 0;

function makeRequest(url: string, init: ProxyFetchInit): ProxyFetchRequest {
  return { id: `req_${Date.now()}_${++requestCounter}`, url, method: init.method, headers: init.headers,
    body: init.body, timeoutMs: init.timeoutMs };
}

function getElectronAPI(): ElectronBridge | undefined {
  return typeof window !== "undefined" ? window.electronAPI : undefined;
}

export function isElectronEnvironment(): boolean {
  return !!getElectronAPI()?.isElectron || (typeof window !== "undefined" && window.location?.protocol === "file:");
}

function cancelRequest(api: ElectronBridge, id: string): void {
  void api.aiCancel(id).catch(() => {});
}

function proxyError(result: Pick<ProxyFetchResponse, "error" | "errorName">): Error {
  if (result.errorName) return new DOMException(result.error, result.errorName);
  return new TypeError("Electron fetch failed", { cause: result.error });
}

function asResponse(result: ProxyFetchResponse, stream?: ReadableStream<Uint8Array>): Response {
  if (result.status === undefined) throw proxyError(result);
  const body = [204, 205, 304].includes(result.status) ? null : stream ?? result.body ?? null;
  return new Response(body, { status: result.status, statusText: result.statusText, headers: result.headers });
}

export async function proxyFetch(url: string, init: ProxyFetchInit): Promise<Response> {
  const api = getElectronAPI();
  if (!api) return fetch(url, init);

  const { signal } = init;
  signal?.throwIfAborted();
  const request = makeRequest(url, init);
  return new Promise<Response>((resolve, reject) => {
    const abort = () => {
      reject(signal?.reason);
      cancelRequest(api, request.id);
    };
    signal?.addEventListener("abort", abort, { once: true });
    void (async () => {
      try {
        const result = await api.aiFetch(request);
        signal?.throwIfAborted();
        resolve(asResponse(result));
      } catch (error) {
        reject(error);
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    })();
  });
}

export async function proxyFetchStream(url: string, init: ProxyFetchInit): Promise<Response> {
  const api = getElectronAPI();
  if (!api) return fetch(url, init);

  const { signal } = init;
  signal?.throwIfAborted();
  const request = makeRequest(url, init);
  return new Promise<Response>((resolve, reject) => {
    let started = false;
    let closed = false;
    let unsubscribe: (() => void) | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const cleanup = () => {
      closed = true;
      unsubscribe?.();
      signal?.removeEventListener("abort", abort);
    };
    const fail = (error: unknown) => {
      cleanup();
      if (started) streamController.error(error);
      else reject(error);
    };
    const abort = () => {
      fail(signal?.reason);
      cancelRequest(api, request.id);
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { streamController = controller; },
      cancel() {
        cleanup();
        cancelRequest(api, request.id);
      },
    });
    try {
      unsubscribe = api.onStreamEvent(request.id, (event) => {
        if (closed) return;
        switch (event.type) {
          case "start":
            if (started) return;
            resolve(asResponse({ ok: true, ...event }, stream));
            started = true;
            break;
          case "chunk":
            if (started) streamController.enqueue(encoder.encode(event.data));
            break;
          case "end":
            cleanup();
            if (started) streamController.close();
            else reject(proxyError({ error: "Stream ended without response headers" }));
            break;
          case "error":
            fail(proxyError(event));
            break;
        }
      });
      signal?.addEventListener("abort", abort, { once: true });
      void api.aiFetchStream(request).then((result) => {
        if (closed) return;
        if (started) {
          if (!result.ok) fail(proxyError(result));
          return;
        }
        const response = asResponse(result);
        cleanup();
        resolve(response);
      }).catch((error: unknown) => { if (!closed) fail(error); });
    } catch (error) {
      fail(error);
    }
  });
}
