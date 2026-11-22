import { contextBridge, ipcRenderer } from "electron";

export interface ProxyFetchRequest {
  id: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface ProxyFetchResponse {
  ok: boolean;
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: string;
  error?: string;
  errorName?: "AbortError" | "TimeoutError";
}

export type StreamEvent =
  | { type: "start"; status: number; statusText: string; headers: Record<string, string> }
  | { type: "chunk"; data: string }
  | { type: "end" }
  | { type: "error"; error: string; errorName?: ProxyFetchResponse["errorName"] };

export interface ElectronBridge {
  isElectron: boolean;
  platform: string;
  getVersion: () => Promise<string>;
  openExternal: (url: string) => Promise<void>;
  openUserDataFolder: () => Promise<string>;
  minimize: () => Promise<void>;
  maximize: () => Promise<void>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
  /** AI 请求代理（非流式） */
  aiFetch: (request: ProxyFetchRequest) => Promise<ProxyFetchResponse>;
  /** AI 请求代理（流式 SSE）：返回 Promise，流数据通过 onStreamEvent 回调推送 */
  aiFetchStream: (request: ProxyFetchRequest) => Promise<ProxyFetchResponse>;
  /** 中止 AI 请求 */
  aiCancel: (id: string) => Promise<void>;
  /** 监听流式事件 */
  onStreamEvent: (id: string, callback: (event: StreamEvent) => void) => () => void;
  /** safeStorage 加密 */
  encryptSecret: (plaintext: string) => Promise<string | null>;
  /** safeStorage 解密 */
  decryptSecret: (ciphertext: string) => Promise<string | null>;
  /** safeStorage 是否可用 */
  isEncryptionAvailable: () => Promise<boolean>;
}

const electronAPI: ElectronBridge = {
  isElectron: true,
  platform: process.platform,
  getVersion: () => ipcRenderer.invoke("app:version"),
  openExternal: (url: string) => ipcRenderer.invoke("app:openExternal", url),
  openUserDataFolder: () => ipcRenderer.invoke("app:openUserDataFolder"),
  minimize: () => ipcRenderer.invoke("window:minimize"),
  maximize: () => ipcRenderer.invoke("window:maximize"),
  close: () => ipcRenderer.invoke("window:close"),
  isMaximized: () => ipcRenderer.invoke("window:isMaximized"),

  aiFetch: (request: ProxyFetchRequest) => ipcRenderer.invoke("ai:fetch", request),
  aiFetchStream: (request: ProxyFetchRequest) => ipcRenderer.invoke("ai:fetchStream", request),
  aiCancel: (id: string) => ipcRenderer.invoke("ai:cancel", id),
  onStreamEvent: (id: string, callback: (event: StreamEvent) => void) => {
    const channelId = `ai:stream:${id}`;
    const listener = (_event: Electron.IpcRendererEvent, data: StreamEvent) => callback(data);
    ipcRenderer.on(channelId, listener);
    return () => { ipcRenderer.removeListener(channelId, listener); };
  },

  encryptSecret: (plaintext: string) => ipcRenderer.invoke("secureStorage:encrypt", plaintext),
  decryptSecret: (ciphertext: string) => ipcRenderer.invoke("secureStorage:decrypt", ciphertext),
  isEncryptionAvailable: () => ipcRenderer.invoke("secureStorage:isAvailable"),
};

contextBridge.exposeInMainWorld("electronAPI", electronAPI);
