import { app, BrowserWindow, shell, ipcMain, session, safeStorage, net } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import type { ProxyFetchRequest, ProxyFetchResponse, StreamEvent } from "./preload";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 保持单实例互斥锁，防止多开造成 IndexedDB 冲突
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  // 必须 return/退出后续逻辑，否则第二个实例仍会创建窗口
} else {

let mainWindow: BrowserWindow | null = null;

// ─── openExternal 速率限制（每分钟最多 5 次） ───
const openExternalTimestamps: number[] = [];
const OPEN_EXTERNAL_RATE_LIMIT = 5;
const OPEN_EXTERNAL_WINDOW_MS = 60_000;

function isRateLimited(): boolean {
  const now = Date.now();
  while (openExternalTimestamps.length > 0 && now - openExternalTimestamps[0] > OPEN_EXTERNAL_WINDOW_MS) {
    openExternalTimestamps.shift();
  }
  if (openExternalTimestamps.length >= OPEN_EXTERNAL_RATE_LIMIT) return true;
  openExternalTimestamps.push(now);
  return false;
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function isAllowedExternalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

// ─── CSP 注入（覆盖 dev 与生产） ───
function setupCSP(): void {
  const isDev = !!process.env.VITE_DEV_SERVER_URL;
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const csp = isDev
      // 开发模式：vite HMR 需要 unsafe-inline/eval + ws: 连接
      ? [
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "font-src 'self' data:",
          "connect-src 'self' https: http: ws: wss:",
          "frame-src 'self' https: blob:",
          "worker-src 'self' blob:",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'none'",
          "frame-ancestors 'self'",
        ].join("; ")
      : [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          "img-src 'self' data: blob:",
          "font-src 'self' data:",
          // Electron 下 AI 请求走主进程代理，不需要 connect-src https:
          // 保留 'self' 供 IndexedDB / 本地资源使用
          "connect-src 'self'",
          "frame-src 'self' https: blob:",
          "worker-src 'self' blob:",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'none'",
          "frame-ancestors 'self'",
        ].join("; ");

    const headers = { ...details.responseHeaders };
    // 移除已有的 CSP 头（如 vite dev server 可能注入的）
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "content-security-policy") delete headers[key];
    }
    headers["Content-Security-Policy"] = [csp];
    callback({ responseHeaders: headers });
  });
}

function isAppEntryUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const devServerUrl = process.env.VITE_DEV_SERVER_URL;
    if (devServerUrl) {
      const entry = new URL(devServerUrl);
      return url.origin === entry.origin && url.pathname === entry.pathname;
    }
    return url.protocol === "file:" && path.relative(path.join(__dirname, "../dist/index.html"), fileURLToPath(url)) === "";
  } catch {
    return false;
  }
}

function isTrustedAppFrame(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  return !!frame && event.sender === mainWindow?.webContents &&
    frame === event.sender.mainFrame && isAppEntryUrl(frame.url);
}

// ─── AI 请求代理（主进程 net.fetch，支持流式 SSE） ───
function parseHexIpv4(hexStr: string): string | null {
  const parts = hexStr.split(":");
  if (parts.length === 2) {
    const hi = parseInt(parts[0], 16);
    const lo = parseInt(parts[1], 16);
    if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
      return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    }
  }
  return null;
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const raw = hostname.toLowerCase();
  const lower = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (lower === "::1" || lower === "0.0.0.0" || lower === "::") return true;
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;

  // 深度防御：处理 IPv4 映射/兼容的 IPv6 十六进制规范化格式（如 ::ffff:7f00:1, ::7f00:1）
  if (lower.startsWith("::ffff:")) {
    const rest = lower.slice(7);
    const mapped = parseHexIpv4(rest) ?? rest;
    return isPrivateOrLoopbackHost(mapped);
  }
  if (lower.startsWith("::") && lower.includes(":")) {
    const rest = lower.slice(2);
    const mapped = parseHexIpv4(rest);
    if (mapped) return isPrivateOrLoopbackHost(mapped);
  }

  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(lower)) return true; // CGNAT
  if (/^(22[4-9]|2[3-5]\d)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true; // 组播与保留段
  return false;
}

function validateProxyUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (isPrivateOrLoopbackHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function setupFetchProxy(): void {
  const activeRequests = new Map<string, AbortController>();
  const defaultTimeoutMs = 120_000;
  const requestKey = (event: IpcMainInvokeEvent, id: string) =>
    `${event.sender.id}:${event.senderFrame?.processId}:${event.senderFrame?.routingId}:${id}`;

  async function handleFetch(event: IpcMainInvokeEvent, request: ProxyFetchRequest, stream: boolean): Promise<ProxyFetchResponse> {
    const frame = event.senderFrame;
    if (!frame || !isTrustedAppFrame(event) || !request?.id || !validateProxyUrl(request.url)) {
      return { ok: false, error: "AI 请求或服务地址无效" };
    }
    const key = requestKey(event, request.id);
    if (activeRequests.has(key)) return { ok: false, error: "AI 请求已在执行" };

    const controller = new AbortController();
    activeRequests.set(key, controller);
    const { signal } = controller;
    const sender = event.sender;
    const onSenderGone = () => controller.abort();
    sender.once("destroyed", onSenderGone);
    sender.once("render-process-gone", onSenderGone);
    const timeoutMs = request.timeoutMs && Number.isSafeInteger(request.timeoutMs) &&
      request.timeoutMs > 0 && request.timeoutMs <= 2_147_483_647 ? request.timeoutMs : defaultTimeoutMs;
    const timeout = setTimeout(() => controller.abort(new DOMException("AI 请求超时", "TimeoutError")), timeoutMs);
    const channel = `ai:stream:${request.id}`;
    const send = (data: StreamEvent) => {
      if (!frame.isDestroyed()) frame.send(channel, data);
    };
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let complete = false;
    let started = false;

    try {
      const response = await net.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal,
        redirect: "error",
      });
      const metadata = {
        status: response.status,
        statusText: response.statusText,
        headers: Object.fromEntries(response.headers),
      };
      if (!stream || !response.ok || !response.body) {
        const body = await response.text();
        signal.throwIfAborted();
        return { ok: response.ok, ...metadata, body };
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      send({ type: "start", ...metadata });
      started = true;
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        const data = decoder.decode(value, { stream: true });
        if (data) send({ type: "chunk", data });
      }
      complete = true;
      const remaining = decoder.decode();
      if (remaining) send({ type: "chunk", data: remaining });
      send({ type: "end" });
      return { ok: true, ...metadata };
    } catch (error) {
      const errorName = signal.aborted
        ? signal.reason?.name === "TimeoutError" ? "TimeoutError" : "AbortError"
        : undefined;
      const message = signal.aborted ? signal.reason?.message : (error as Error)?.message;
      const failure = { ok: false, error: message ?? "AI 请求失败", errorName } as const;
      if (started) send({ type: "error", error: failure.error, errorName });
      return failure;
    } finally {
      if (reader) {
        if (!complete) void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      clearTimeout(timeout);
      sender.off("destroyed", onSenderGone);
      sender.off("render-process-gone", onSenderGone);
      activeRequests.delete(key);
    }
  }

  ipcMain.handle("ai:fetch", (event, request: ProxyFetchRequest) => handleFetch(event, request, false));
  ipcMain.handle("ai:fetchStream", (event, request: ProxyFetchRequest) => handleFetch(event, request, true));
  ipcMain.handle("ai:cancel", (event, id: string) => {
    if (isTrustedAppFrame(event)) activeRequests.get(requestKey(event, id))?.abort();
  });
}

// ─── safeStorage 加密/解密 IPC ───
function setupSafeStorage(): void {
  const canEncrypt = () => safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
  ipcMain.handle("secureStorage:encrypt", (event, plaintext: string): string | null => {
    if (!isTrustedAppFrame(event) || !canEncrypt()) return null;
    const encrypted = safeStorage.encryptString(plaintext);
    return encrypted.toString("base64");
  });

  ipcMain.handle("secureStorage:decrypt", (event, ciphertext: string): string | null => {
    if (!isTrustedAppFrame(event) || !safeStorage.isEncryptionAvailable()) return null;
    try {
      const buffer = Buffer.from(ciphertext, "base64");
      return safeStorage.decryptString(buffer);
    } catch {
      return null;
    }
  });

  ipcMain.handle("secureStorage:isAvailable", (event) => isTrustedAppFrame(event) && canEncrypt());
}

function createWindow(): void {
  const iconPath = path.join(__dirname, "../build/icon.png");

  const preloadPath = [
    path.join(__dirname, "preload.mjs"),
    path.join(__dirname, "preload.js"),
    path.join(__dirname, "preload.cjs"),
  ].find((p) => fs.existsSync(p)) ?? path.join(__dirname, "preload.mjs");

  mainWindow = new BrowserWindow({
    title: "Worldloom Engine · 织世引擎",
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: "#0f172a",
    autoHideMenuBar: true,
    show: false, // 准备好后再展示，避免白屏闪烁
    icon: iconPath,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // webSecurity 保持默认 true（不再禁用）
      // AI 请求跨域通过主进程 net.fetch 代理解决
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  // 拦截外部链接：协议白名单 + 速率限制
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url) && !isRateLimited()) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  // 拦截窗口内跳转与重定向，防止恶意网页继承 Preload 凭据
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isAppEntryUrl(url)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url) && !isRateLimited()) {
        void shell.openExternal(url);
      }
    }
  });

  mainWindow.webContents.on("will-redirect", (event, url) => {
    if (!isAppEntryUrl(url)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url) && !isRateLimited()) {
        void shell.openExternal(url);
      }
    }
  });

  // 加载页面：开发环境加载 dev server，生产环境加载离线打包产物
  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.whenReady().then(() => {
  // CSP 注入
  setupCSP();

  // 注册 IPC 原生接口
  ipcMain.handle("app:version", () => app.getVersion());
  ipcMain.handle("app:openExternal", async (_e, url: string) => {
    if (!isAllowedExternalUrl(url)) return;
    if (isRateLimited()) return;
    await shell.openExternal(url);
  });
  ipcMain.handle("app:openUserDataFolder", async () => {
    return shell.openPath(app.getPath("userData"));
  });
  ipcMain.handle("window:minimize", () => mainWindow?.minimize());
  ipcMain.handle("window:maximize", () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });
  ipcMain.handle("window:close", () => mainWindow?.close());
  ipcMain.handle("window:isMaximized", () => mainWindow?.isMaximized() ?? false);

  // AI 请求代理
  setupFetchProxy();
  // safeStorage 加密
  setupSafeStorage();

  createWindow();
});

} // end of single-instance lock else block
