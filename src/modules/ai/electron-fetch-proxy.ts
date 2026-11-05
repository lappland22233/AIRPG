/**
 * Electron 主进程 fetch 代理：当运行在 Electron 环境时，AI 请求经 IPC 转发到主进程
 * net.fetch（绕过渲染进程 CORS 限制），支持流式 SSE 转发。
 *
 * 浏览器模式下此模块不生效，保持原生 fetch。
 */

let requestCounter = 0;
function generateRequestId(): string {
  return `req_${Date.now()}_${++requestCounter}`;
}

function getElectronAPI(): Window["electronAPI"] | undefined {
  return typeof window !== "undefined" ? window.electronAPI : undefined;
}

/** 是否在 Electron 环境中运行 */
export function isElectronEnvironment(): boolean {
  return !!getElectronAPI()?.isElectron;
}

export interface ProxyResponse {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * 非流式 fetch 代理：Electron 下走 IPC，浏览器下走原生 fetch。
 * 返回统一结构，调用方无需区分环境。
 */
export async function proxyFetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<Response> {
  const api = getElectronAPI();
  if (!api) {
    // 浏览器模式：原生 fetch
    return fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal,
    });
  }

  const id = generateRequestId();
  const result = await api.aiFetch({
    id,
    url,
    method: init.method,
    headers: init.headers,
    body: init.body,
  });

  if (!result.ok && !result.status) {
    // 网络层错误（URL 校验失败或 net.fetch 异常）
    throw new TypeError(result.error ?? "Electron fetch proxy error");
  }

  // 构造一个兼容 Response 接口的对象
  return new ProxyResponseImpl(
    result.status ?? 0,
    result.statusText ?? "",
    result.headers ?? {},
    result.body ?? "",
  );
}

/**
 * 流式 fetch 代理：Electron 下走 IPC + webContents.send 分片推送，
 * 返回 ReadableStream 供 SSE 解析器消费。浏览器下走原生 fetch。
 */
export async function proxyFetchStream(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
): Promise<Response> {
  const api = getElectronAPI();
  if (!api) {
    return fetch(url, {
      method: init.method,
      headers: init.headers,
      body: init.body,
      signal: init.signal,
    });
  }

  const id = generateRequestId();

  // 创建 ReadableStream，通过 IPC 事件填充
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      let closed = false;

      const unsubscribe = api.onStreamEvent(id, (event) => {
        if (closed) return;
        switch (event.type) {
          case "chunk":
            if (event.data) controller.enqueue(encoder.encode(event.data));
            break;
          case "end":
            closed = true;
            controller.close();
            unsubscribe();
            break;
          case "error":
            closed = true;
            controller.error(new Error(event.error ?? "Stream error"));
            unsubscribe();
            break;
        }
      });

      // 处理 abort signal
      if (init.signal) {
        if (init.signal.aborted) {
          closed = true;
          controller.error(new DOMException("Aborted", "AbortError"));
          unsubscribe();
          void api.aiAbortStream(id);
          return;
        }
        init.signal.addEventListener("abort", () => {
          if (!closed) {
            closed = true;
            controller.error(new DOMException("Aborted", "AbortError"));
            unsubscribe();
            void api.aiAbortStream(id);
          }
        }, { once: true });
      }
    },
  });

  // 发起流式请求（异步，流数据通过 onStreamEvent 推送）
  const resultPromise = api.aiFetchStream({
    id,
    url,
    method: init.method,
    headers: init.headers,
    body: init.body,
  });

  // 等待初始响应头（非流式错误在此返回）
  const result = await resultPromise;
  if (!result.ok && result.body !== undefined && result.status && result.status >= 400) {
    // HTTP 错误：返回带 body 的非流式响应
    return new ProxyResponseImpl(
      result.status,
      result.statusText ?? "",
      result.headers ?? {},
      result.body ?? "",
    );
  }
  if (!result.ok && !result.status) {
    throw new TypeError(result.error ?? "Electron stream proxy error");
  }

  // 成功：返回带 ReadableStream body 的响应
  return new ProxyStreamResponseImpl(result.status ?? 200, stream);
}

/** 兼容 Response 接口的非流式实现 */
class ProxyResponseImpl implements Response {
  readonly type: ResponseType = "basic";
  readonly redirected = false;
  readonly url = "";
  readonly body: ReadableStream<Uint8Array> | null = null;
  readonly bodyUsed = false;

  constructor(
    public readonly status: number,
    public readonly statusText: string,
    private readonly _headers: Record<string, string>,
    private readonly _body: string,
  ) {}

  get ok(): boolean { return this.status >= 200 && this.status < 300; }
  get headers(): Headers {
    const h = new Headers();
    for (const [k, v] of Object.entries(this._headers)) h.set(k, v);
    return h;
  }

  async text(): Promise<string> { return this._body; }
  async json(): Promise<unknown> { return JSON.parse(this._body); }
  async arrayBuffer(): Promise<ArrayBuffer> { return new TextEncoder().encode(this._body).buffer; }
  async blob(): Promise<Blob> { return new Blob([this._body]); }
  async bytes(): Promise<Uint8Array> { return new TextEncoder().encode(this._body); }
  async formData(): Promise<FormData> { throw new Error("Not supported"); }
  clone(): Response { return new ProxyResponseImpl(this.status, this.statusText, this._headers, this._body); }
}

/** 兼容 Response 接口的流式实现 */
class ProxyStreamResponseImpl implements Response {
  readonly type: ResponseType = "basic";
  readonly redirected = false;
  readonly url = "";
  readonly statusText = "";
  readonly headers = new Headers();
  readonly bodyUsed = false;

  constructor(
    public readonly status: number,
    public readonly body: ReadableStream<Uint8Array>,
  ) {}

  get ok(): boolean { return this.status >= 200 && this.status < 300; }
  async text(): Promise<string> { throw new Error("Use body reader for streaming"); }
  async json(): Promise<unknown> { throw new Error("Use body reader for streaming"); }
  async arrayBuffer(): Promise<ArrayBuffer> { throw new Error("Use body reader for streaming"); }
  async blob(): Promise<Blob> { throw new Error("Use body reader for streaming"); }
  async bytes(): Promise<Uint8Array> { throw new Error("Use body reader for streaming"); }
  async formData(): Promise<FormData> { throw new Error("Not supported"); }
  clone(): Response { return this; }
}
