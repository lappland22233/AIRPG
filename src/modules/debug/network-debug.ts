import { reactive, readonly } from "vue";

export interface NetworkDebugRecord {
  id: string;
  method: string;
  url: string;
  status: "pending" | "success" | "error" | "aborted";
  statusCode?: number;
  startedAt: number;
  durationMs?: number;
  requestBody?: string;
  responseBody?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  error?: string;
  truncated?: boolean;
}

const MAX_RECORDS = 200;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const MAX_ACTIVE_RESPONSE_READERS = 4;
const encoder = new TextEncoder();
const safeHeaders = new Set(["accept", "content-type", "content-length", "cache-control", "content-encoding"]);
const state = reactive<{ enabled: boolean; records: NetworkDebugRecord[] }>({ enabled: false, records: [] });
let epoch = 0;
let sequence = 0;
let restore: (() => void) | undefined;
const activeReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();
let activeBodyBytes = 0;

export function useNetworkDebug() { return readonly(state); }

function size(value: string): number { return encoder.encode(value).length; }
function limit(value: string): { text: string; truncated: boolean } {
  const bytes = encoder.encode(value);
  if (bytes.length <= MAX_BODY_BYTES) return { text: value, truncated: false };
  return { text: new TextDecoder().decode(bytes.subarray(0, MAX_BODY_BYTES)), truncated: true };
}
function redact(value: string, secrets: string[] = []): string {
  let result = value;
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join("[已脱敏]");
  }
  // A streamed credential may be split across chunks; hide any trailing prefix too.
  for (const secret of secrets) {
    for (let n = Math.min(secret.length - 1, result.length); n >= 3; n--) {
      if (result.endsWith(secret.slice(0, n))) { result = result.slice(0, -n) + "[已脱敏]"; break; }
    }
  }
  return result
    .replace(/(\bBearer\s+)[^\s"',;]*/gi, "$1[已脱敏]")
    .replace(/("(?:api[_-]?key|access[_-]?token|authorization|password|secret|token)"\s*:\s*")[^"]*/gi, "$1[已脱敏]")
    .replace(/\bsk-[A-Za-z0-9_-]*/g, "[已脱敏]");
}
function safeUrl(input: string): string {
  try {
    const url = new URL(input, typeof location === "undefined" ? "http://localhost" : location.href);
    url.username = ""; url.password = "";
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, "[已脱敏]");
    url.hash = "";
    return url.toString();
  } catch { return redact(input.split("?")[0]); }
}
function headersSnapshot(headers: Headers): { headers: Record<string, string>; secrets: string[] } {
  const result: Record<string, string> = {};
  const secrets: string[] = [];
  headers.forEach((value, name) => {
    const safe = safeHeaders.has(name.toLowerCase());
    result[name] = safe ? redact(value) : "[已脱敏]";
    if (!safe) {
      secrets.push(value);
      const bearer = /^Bearer\s+(.+)$/i.exec(value);
      if (bearer) secrets.push(bearer[1]);
    }
  });
  return { headers: result, secrets };
}
function keepWithinBudget(): void {
  while (state.records.length > MAX_RECORDS) state.records.shift();
  let bytes = 0;
  for (let i = state.records.length - 1; i >= 0; i--) {
    bytes += size(JSON.stringify(state.records[i]));
    if (bytes + activeBodyBytes > MAX_TOTAL_BYTES) { state.records.splice(0, i + 1); break; }
  }
}
function update(id: string, generation: number, patch: Partial<NetworkDebugRecord>): void {
  if (!state.enabled || epoch !== generation) return;
  const record = state.records.find((entry) => entry.id === id);
  if (!record) return;
  Object.assign(record, patch);
  keepWithinBudget();
}
function begin(method: string, url: string): { id: string; generation: number; started: number } {
  const started = Date.now();
  const id = `${started}-${++sequence}`;
  state.records.push({ id, method, url: safeUrl(url), status: "pending", startedAt: started });
  keepWithinBudget();
  return { id, generation: epoch, started };
}
function bodyText(body: BodyInit | null | undefined, secrets: string[]): { text: string; truncated: boolean } | undefined {
  if (body == null) return undefined;
  let text: string;
  if (typeof body === "string") text = body;
  else if (body instanceof URLSearchParams) {
    const params = new URLSearchParams(body);
    for (const key of [...params.keys()]) if (/key|token|secret|password|auth/i.test(key)) params.set(key, "[已脱敏]");
    text = params.toString();
  } else return { text: "[非文本请求正文，无法显示]", truncated: false };
  return limit(redact(text, secrets));
}
function isText(headers: Headers): boolean {
  const contentType = headers.get("content-type")?.toLowerCase() ?? "";
  return !contentType || /text\/|json|xml|javascript|event-stream|form-urlencoded/.test(contentType);
}
async function captureResponse(response: Response, entry: ReturnType<typeof begin>, secrets: string[], signal?: AbortSignal | null): Promise<boolean> {
  if (!state.enabled || epoch !== entry.generation || !state.records.some((record) => record.id === entry.id)) return false;
  if (!response.body || response.type === "opaque") return false;
  if (activeReaders.size >= MAX_ACTIVE_RESPONSE_READERS) {
    update(entry.id, entry.generation, { responseBody: "[并发响应采集达到上限，正文不可读取]", truncated: true });
    return false;
  }
  if (!isText(response.headers)) {
    update(entry.id, entry.generation, { responseBody: "[非文本响应正文，无法显示]" });
    return false;
  }
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    reader = response.clone().body?.getReader();
    if (!reader) return false;
    activeReaders.add(reader);
    const cancel = () => { void reader?.cancel().catch(() => {}); };
    signal?.addEventListener("abort", cancel, { once: true });
    let raw = "";
    let bytes = 0;
    const decoder = new TextDecoder();
    try {
      while (state.enabled && epoch === entry.generation && state.records.some((record) => record.id === entry.id)) {
        const chunk = await reader.read();
        if (chunk.done) { raw += decoder.decode(); break; }
        const available = Math.max(0, MAX_BODY_BYTES - bytes);
        const slice = chunk.value.subarray(0, available);
        bytes += slice.byteLength;
        activeBodyBytes += slice.byteLength;
        raw += decoder.decode(slice, { stream: true });
        const truncated = slice.byteLength < chunk.value.byteLength || bytes >= MAX_BODY_BYTES;
        update(entry.id, entry.generation, { responseBody: redact(raw, secrets), ...(truncated ? { truncated: true } : {}) });
        if (truncated) { void reader.cancel().catch(() => {}); break; }
      }
      update(entry.id, entry.generation, { responseBody: redact(raw, secrets) });
    } finally {
      signal?.removeEventListener("abort", cancel);
      activeBodyBytes -= bytes;
      activeReaders.delete(reader);
      if (!state.enabled || epoch !== entry.generation || !state.records.some((record) => record.id === entry.id)) void reader.cancel().catch(() => {});
    }
    return false;
  } catch {
    update(entry.id, entry.generation, { responseBody: "[响应正文读取失败]" });
    return true;
  }
}
function installFetch(): () => void {
  const original = globalThis.fetch;
  if (typeof original !== "function") return () => {};
  const wrapped: typeof fetch = function(input, init) {
    if (!state.enabled) return original.call(globalThis, input, init);
    let entry: ReturnType<typeof begin> | undefined;
    let secrets: string[] = [];
    let signal: AbortSignal | null | undefined;
    try {
      const request = typeof Request !== "undefined" && input instanceof Request ? input : undefined;
      entry = begin((init?.method ?? request?.method ?? "GET").toUpperCase(), request?.url ?? String(input));
      signal = init?.signal ?? request?.signal;
      const snapshot = headersSnapshot(new Headers(init?.headers ?? request?.headers));
      secrets = [...snapshot.secrets, ...urlSecrets(request?.url ?? String(input))];
      const body = bodyText(init?.body, secrets);
      update(entry.id, entry.generation, { requestHeaders: snapshot.headers, ...(body ? { requestBody: body.text, truncated: body.truncated } : request?.body ? { requestBody: "[Request 流正文无法安全读取]" } : {}) });
    } catch { /* diagnostics must never change the request */ }
    let promise: Promise<Response>;
    try { promise = original.call(globalThis, input, init); }
    catch (error) {
      if (entry) update(entry.id, entry.generation, { status: "error", durationMs: Date.now() - entry.started, error: redact(error instanceof Error ? error.message : String(error), secrets) });
      throw error;
    }
    if (entry) {
      const captured = entry;
      void promise.then((response) => {
        try {
          const snapshot = headersSnapshot(response.headers);
          update(captured.id, captured.generation, { statusCode: response.status, responseHeaders: snapshot.headers });
          void captureResponse(response, captured, secrets, signal).then((streamFailed) => {
            update(captured.id, captured.generation, { status: signal?.aborted ? "aborted" : response.ok && !streamFailed ? "success" : "error", durationMs: Date.now() - captured.started });
          });
        } catch { update(captured.id, captured.generation, { status: response.ok ? "success" : "error", durationMs: Date.now() - captured.started }); }
      }, (error: unknown) => {
        const aborted = signal?.aborted || (error instanceof Error && error.name === "AbortError");
        update(captured.id, captured.generation, { status: aborted ? "aborted" : "error", durationMs: Date.now() - captured.started, error: redact(error instanceof Error ? error.message : String(error), secrets) });
      });
    }
    return promise;
  };
  globalThis.fetch = wrapped;
  return () => { if (globalThis.fetch === wrapped) globalThis.fetch = original; };
}

interface XhrInfo { method: string; url: string; headers: Array<[string, string]> }
function installXhr(): () => void {
  if (typeof XMLHttpRequest === "undefined") return () => {};
  const proto = XMLHttpRequest.prototype;
  const originalOpen = proto.open;
  const originalHeader = proto.setRequestHeader;
  const originalSend = proto.send;
  const info = new WeakMap<XMLHttpRequest, XhrInfo>();
  const wrappedOpen = function(this: XMLHttpRequest, ...args: Parameters<typeof originalOpen>) {
    const result = originalOpen.apply(this, args);
    info.set(this, { method: String(args[0]).toUpperCase(), url: String(args[1]), headers: [] });
    return result;
  } as typeof originalOpen;
  const wrappedHeader = function(this: XMLHttpRequest, name: string, value: string) {
    const result = originalHeader.call(this, name, value);
    info.get(this)?.headers.push([name, value]);
    return result;
  };
  const wrappedSend = function(this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    const metadata = info.get(this);
    let sendEntry: ReturnType<typeof begin> | undefined;
    let sendSecrets: string[] = [];
    if (state.enabled && metadata) {
      try {
        const entry = begin(metadata.method, metadata.url);
        sendEntry = entry;
        const snapshot = headersSnapshot(new Headers(metadata.headers));
        const secrets = [...snapshot.secrets, ...urlSecrets(metadata.url)];
        sendSecrets = secrets;
        const request = bodyText(body as BodyInit | null | undefined, secrets);
        update(entry.id, entry.generation, { requestHeaders: snapshot.headers, ...(request ? { requestBody: request.text, truncated: request.truncated } : {}) });
        const capture = () => {
          try {
            if (this.readyState >= 2) {
              const responseHeaders = new Headers();
              for (const line of this.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
                const index = line.indexOf(":");
                if (index > 0) responseHeaders.append(line.slice(0, index).trim(), line.slice(index + 1).trim());
              }
              update(entry.id, entry.generation, { statusCode: this.status, responseHeaders: headersSnapshot(responseHeaders).headers });
            }
            if ((this.responseType === "" || this.responseType === "text") && this.readyState >= 3) {
              const text = limit(redact(this.responseText, secrets));
              update(entry.id, entry.generation, { responseBody: text.text, ...(text.truncated ? { truncated: true } : {}) });
            } else if (this.readyState === 4 && this.responseType !== "" && this.responseType !== "text") {
              update(entry.id, entry.generation, { responseBody: "[非文本响应正文，无法显示]" });
            }
          } catch { /* browser denied access */ }
        };
        let terminal: "error" | "aborted" | undefined;
        const onError = () => { terminal = "error"; };
        const onAbort = () => { terminal = "aborted"; };
        const onEnd = () => {
          capture();
          update(entry.id, entry.generation, { status: terminal ?? (this.status >= 200 && this.status < 400 ? "success" : "error"), durationMs: Date.now() - entry.started });
          this.removeEventListener("readystatechange", capture);
          this.removeEventListener("progress", capture);
          this.removeEventListener("error", onError);
          this.removeEventListener("abort", onAbort);
          this.removeEventListener("loadend", onEnd);
        };
        this.addEventListener("readystatechange", capture);
        this.addEventListener("progress", capture);
        this.addEventListener("error", onError);
        this.addEventListener("abort", onAbort);
        this.addEventListener("loadend", onEnd);
      } catch { /* diagnostics must never change the request */ }
    }
    try { return originalSend.call(this, body as XMLHttpRequestBodyInit | null | undefined); }
    catch (error) {
      if (sendEntry) update(sendEntry.id, sendEntry.generation, { status: "error", durationMs: Date.now() - sendEntry.started, error: redact(error instanceof Error ? error.message : String(error), sendSecrets) });
      throw error;
    }
  } as typeof originalSend;
  proto.open = wrappedOpen;
  proto.setRequestHeader = wrappedHeader;
  proto.send = wrappedSend;
  return () => {
    if (proto.open === wrappedOpen) proto.open = originalOpen;
    if (proto.setRequestHeader === wrappedHeader) proto.setRequestHeader = originalHeader;
    if (proto.send === wrappedSend) proto.send = originalSend;
  };
}

function urlSecrets(value: string): string[] {
  try {
    const url = new URL(value, typeof location === "undefined" ? "http://localhost" : location.href);
    const values = [url.username, url.password];
    url.searchParams.forEach((value, key) => {
      if (value.length >= 4 || /key|token|secret|password|auth|credential|signature/i.test(key)) values.push(value);
    });
    return values.filter(Boolean);
  } catch { return []; }
}

export function clearNetworkDebug(): void {
  epoch++;
  for (const reader of activeReaders) void reader.cancel().catch(() => {});
  activeReaders.clear();
  state.records.splice(0);
}
export function setNetworkDebugEnabled(enabled: boolean): void {
  if (state.enabled === enabled) return;
  clearNetworkDebug();
  state.enabled = enabled;
  if (enabled) {
    const restoreFetch = installFetch();
    const restoreXhr = installXhr();
    restore = () => { restoreFetch(); restoreXhr(); };
  } else {
    restore?.();
    restore = undefined;
  }
}
