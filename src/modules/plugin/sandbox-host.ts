/**
 * 外链插件沙箱宿主（P1-6）：把插件代码关进 `sandbox="allow-scripts"`（无 allow-same-origin）的 iframe，
 * 插件因此运行在**不透明源**上：读不到宿主 localStorage / IndexedDB / DOM / Cookie。
 * 一切能力经 postMessage 协议回到宿主，由宿主逐调用做权限与白名单检查。
 *
 * 能力边界（见 docs/plugins.md，fail-closed）：
 * - 支持：`formula`（表达式字符串）、`worldTemplate`（JSON）、`narrativeHook`（异步回调，可跨 realm）、
 *   `storage`（命名空间存储，需 storage:namespaced 权限）、`log`。
 * - 不支持（安装即拒绝）：需要同步回调或活对象的扩展点（actionType / eventType.reduce /
 *   saveMigrator / questCondition / memoryExtractor），以及会接触明文 API Key 的 `aiProvider`、
 *   需要活 Vue 组件的 `uiPanel` / `debugTab`。
 *
 * 诚实说明：沙箱隔离的是宿主存储与 DOM，**不限制网络出口**——插件仍可自行 fetch 它能访问到的数据。
 */

import { uuid } from "@/db/uuid";
import type { PluginLogger, PluginPermission, PluginStorage } from "@/types";
import {
  SANDBOX_PROTOCOL,
  isSandboxEnvelope,
  parseHookInvoke,
  parseRegistration,
  payloadSize,
  validateEnvelope,
  type SandboxEnvelope,
  type SandboxRegistration,
} from "./sandbox-bridge";

export interface SandboxHostOptions {
  /** 插件 id（会话通道名与日志前缀） */
  pluginId: string;
  /** 已通过白名单校验的 https 入口 */
  entry: string;
  /** 授予的权限集合（宿主侧据此拦截 storage 等能力） */
  granted: ReadonlySet<PluginPermission>;
  storage: PluginStorage;
  log: PluginLogger;
  /** 单次 RPC 超时（毫秒） */
  timeoutMs?: number;
  /** 单条消息载荷上限（字节） */
  maxPayloadBytes?: number;
  /** 注册回调（宿主侧写入门面；抛错即拒绝该注册） */
  onRegister: (registration: SandboxRegistration) => void;
  /** 运行时失败上报（触发插件隔离计数） */
  onFailure?: (error: unknown, context: string) => void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_PAYLOAD_BYTES = 256 * 1024;

/** 沙箱引导页（宿主内联生成，插件自身代码只从白名单 https 入口加载） */
export function buildSandboxDocument(channel: string, entry: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>worldloom plugin sandbox</title></head>
<body><script type="module">
const PROTOCOL = ${JSON.stringify(SANDBOX_PROTOCOL)};
const CHANNEL = ${JSON.stringify(channel)};
const ENTRY = ${JSON.stringify(entry)};
const SUPPORTED_KINDS = ["formula", "worldTemplate", "narrativeHook"];
let granted = [];
let plugin = null;
let seq = 0;
const handlers = new Map();
const pending = new Map();
const post = (envelope) => parent.postMessage(Object.assign({ protocol: PROTOCOL, channel: CHANNEL }, envelope), "*");
const call = (method, params) => new Promise((resolve, reject) => {
  const id = ++seq;
  pending.set(id, { resolve, reject });
  post({ from: "sandbox", kind: "request", id, method, params });
});
const unsupported = (name) => { throw new Error("沙箱不支持该能力：" + name); };
const register = (kind, target, descriptor) => {
  if (!SUPPORTED_KINDS.includes(kind)) unsupported(kind);
  return call("register", { kind, target, descriptor });
};
const api = {
  pluginId: CHANNEL,
  hasPermission: (p) => granted.indexOf(p) >= 0,
  registerFormula: (def) => register("formula", def.name, { name: def.name, expression: def.expression, overrideBuiltin: !!def.overrideBuiltin }),
  registerWorldTemplate: (def) => register("worldTemplate", def.id, { id: def.id, template: def.template }),
  registerNarrativeHook: (def) => {
    if (typeof def.handler !== "function") unsupported("narrativeHook.handler 必须是函数");
    handlers.set(def.id, def.handler);
    return register("narrativeHook", def.id, { id: def.id, phase: def.phase });
  },
  registerActionType: () => unsupported("actionType（需要同步执行，跨 realm 无法表达）"),
  registerEventType: () => unsupported("eventType（自定义事件归约需要就地修改权威状态）"),
  registerQuestCondition: () => unsupported("questCondition（需要宿主状态读取器）"),
  registerMemoryExtractor: () => unsupported("memoryExtractor（需要宿主状态读取器）"),
  registerAiProvider: () => unsupported("aiProvider（适配器会拿到明文 API Key）"),
  registerUiPanel: () => unsupported("uiPanel（活 Vue 组件无法跨 realm）"),
  registerUiComponent: () => unsupported("uiComponent（活 Vue 组件无法跨 realm）"),
  registerDebugTab: () => unsupported("debugTab（活 Vue 组件无法跨 realm）"),
  registerSaveMigrator: () => unsupported("saveMigrator（迁移需要同步执行）"),
  storage: {
    get: (key) => call("storage.get", { key }),
    set: (key, value) => call("storage.set", { key, value }),
    delete: (key) => call("storage.delete", { key }),
    keys: () => call("storage.keys", {}),
  },
  log: {
    debug: (m, d) => void post({ from: "sandbox", kind: "request", id: ++seq, method: "log", params: { level: "debug", message: String(m), detail: d } }),
    info: (m, d) => void post({ from: "sandbox", kind: "request", id: ++seq, method: "log", params: { level: "info", message: String(m), detail: d } }),
    warn: (m, d) => void post({ from: "sandbox", kind: "request", id: ++seq, method: "log", params: { level: "warn", message: String(m), detail: d } }),
    error: (m, d) => void post({ from: "sandbox", kind: "request", id: ++seq, method: "log", params: { level: "error", message: String(m), detail: d } }),
  },
};
const reply = (id, ok, payload) => post(Object.assign({ from: "sandbox", kind: "reply", id, ok }, ok ? { result: payload } : { error: String(payload) }));
window.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.protocol !== PROTOCOL || data.channel !== CHANNEL) return;
  if (data.from !== "host") return;
  if (data.kind === "reply") {
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    if (data.ok) p.resolve(data.result);
    else p.reject(new Error(data.error || "沙箱调用失败"));
    return;
  }
  if (data.kind !== "request") return;
  const run = async () => {
    if (data.method === "setup") {
      granted = (data.params && data.params.permissions) || [];
      const mod = await import(ENTRY);
      plugin = mod.default || mod;
      if (!plugin || typeof plugin.setup !== "function") throw new Error("插件入口必须导出 setup(api)");
      await plugin.setup(api);
      return null;
    }
    if (data.method === "teardown") {
      if (plugin && typeof plugin.teardown === "function") await plugin.teardown();
      return null;
    }
    if (data.method === "invoke") {
      const params = data.params || {};
      if (params.method === "hook.narrative") {
        const handler = handlers.get(params.hookId);
        if (!handler) throw new Error("未注册的叙事钩子：" + params.hookId);
        return (await handler(params.payload)) || null;
      }
      throw new Error("未知的沙箱回调：" + params.method);
    }
    throw new Error("未知方法：" + data.method);
  };
  run().then((result) => reply(data.id, true, result === undefined ? null : result), (error) => reply(data.id, false, error && error.message ? error.message : error));
});
post({ from: "sandbox", kind: "event", id: 0, method: "ready" });
</script></body></html>`;
}

/**
 * 沙箱宿主：生命周期（创建 iframe → ready → setup → invoke → dispose）、
 * 协议校验、超时与失败隔离都在这里收口。
 */
export class PluginSandboxHost {
  private iframe?: HTMLIFrameElement;
  private readonly channel = `sbx-${uuid()}`;
  private readonly pending = new Map<number, PendingCall>();
  private seq = 0;
  private readonly timeoutMs: number;
  private readonly maxPayloadBytes: number;
  private handler?: (event: MessageEvent) => void;

  constructor(private readonly options: SandboxHostOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  }

  get protocolChannel(): string {
    return this.channel;
  }

  get isRunning(): boolean {
    return !!this.iframe;
  }

  /** 创建沙箱并等待 ready（宿主文档必须可用；无 DOM 环境直接报错） */
  async start(): Promise<void> {
    if (typeof document === "undefined") {
      throw new Error("外链插件沙箱需要浏览器 DOM 环境（当前环境不可用）");
    }
    if (this.iframe) return;
    const iframe = document.createElement("iframe");
    // 关键：allow-scripts 且**不给** allow-same-origin → 不透明源，读不到宿主存储与 DOM
    iframe.setAttribute("sandbox", "allow-scripts");
    iframe.setAttribute("referrerpolicy", "no-referrer");
    iframe.setAttribute("aria-hidden", "true");
    iframe.style.display = "none";
    iframe.srcdoc = buildSandboxDocument(this.channel, this.options.entry);
    this.handler = (event: MessageEvent) => this.onMessage(event);
    window.addEventListener("message", this.handler);
    this.iframe = iframe;
    document.body.appendChild(iframe);

    const ready = new Promise<void>((resolve) => {
      const check = setInterval(() => {
        // ready 事件由 onMessage 处理时写入标记
        if (this.readyReceived) {
          clearInterval(check);
          resolve();
        }
      }, 20);
      setTimeout(() => {
        clearInterval(check);
        resolve();
      }, this.timeoutMs);
    });
    await ready;
    if (!this.readyReceived) throw new Error("插件沙箱未在超时内就绪（入口不可达或被 CORS 拒绝）");
  }

  private readyReceived = false;

  /** 在沙箱内执行插件 setup（注册请求经 onRegister 分流到宿主门面） */
  async setup(): Promise<void> {
    await this.request("setup", { permissions: [...this.options.granted] });
  }

  async teardown(): Promise<void> {
    if (!this.isRunning) return;
    try {
      await this.request("teardown", {});
    } catch (error) {
      this.options.onFailure?.(error, "sandbox.teardown");
    }
  }

  /** 回调沙箱（叙事钩子等）；返回沙箱侧结果（必须是可 JSON 序列化的数据） */
  async invokeHook(hookId: string, payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const result = await this.request("invoke", { method: "hook.narrative", hookId, payload });
    if (!result || typeof result !== "object") return null;
    return result as Record<string, unknown>;
  }

  /** 拆掉 iframe 与监听，拒绝所有在途调用 */
  dispose(): void {
    if (this.handler) window.removeEventListener("message", this.handler);
    this.iframe?.remove();
    this.iframe = undefined;
    this.readyReceived = false;
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(new Error("沙箱已销毁"));
      this.pending.delete(id);
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (!this.iframe?.contentWindow) return Promise.reject(new Error("沙箱未启动"));
    const id = ++this.seq;
    const envelope: SandboxEnvelope = {
      protocol: SANDBOX_PROTOCOL,
      channel: this.channel,
      from: "host",
      kind: "request",
      id,
      method,
      params,
    };
    if (payloadSize(params) > this.maxPayloadBytes) {
      return Promise.reject(new Error(`沙箱调用载荷过大：${method}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`沙箱调用超时（${method}，${this.timeoutMs}ms）`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.iframe!.contentWindow!.postMessage(envelope, "*");
    });
  }

  private onMessage(event: MessageEvent): void {
    // 来源窗口必须是本沙箱 iframe（不透明源下 origin 为 "null"，不能靠 origin 判断）
    if (!this.iframe || event.source !== this.iframe.contentWindow) return;
    const data = event.data;
    if (!isSandboxEnvelope(data)) return;
    if (data.channel !== this.channel) return;
    const check = validateEnvelope(data, "host", this.maxPayloadBytes);
    if (!check.ok) {
      this.options.log.warn(`沙箱消息被拒绝：${check.error}`);
      return;
    }

    if (data.kind === "event" && data.method === "ready") {
      this.readyReceived = true;
      return;
    }
    if (data.kind === "reply") {
      const call = this.pending.get(data.id);
      if (!call) return;
      this.pending.delete(data.id);
      clearTimeout(call.timer);
      if (data.ok) call.resolve(data.result);
      else call.reject(new Error(data.error ?? "沙箱调用失败"));
      return;
    }
    if (data.kind === "request") {
      this.handleSandboxRequest(data);
    }
  }

  /** 沙箱 → 宿主的历史请求：逐方法做权限与形状检查，失败只回错误不抛出 */
  private handleSandboxRequest(envelope: SandboxEnvelope): void {
    const reply = (ok: boolean, payload: unknown): void => {
      const message: SandboxEnvelope = {
        protocol: SANDBOX_PROTOCOL,
        channel: this.channel,
        from: "host",
        kind: "reply",
        id: envelope.id,
        method: envelope.method,
        ok,
        ...(ok ? { result: payload } : { error: String(payload) }),
      };
      this.iframe?.contentWindow?.postMessage(message, "*");
    };
    void (async () => {
      try {
        switch (envelope.method) {
          case "register": {
            const registration = parseRegistration(envelope.params);
            if (!registration) throw new Error("注册声明非法或不在沙箱支持清单内");
            this.options.onRegister(registration);
            reply(true, { registered: registration.target });
            return;
          }
          case "storage.get": {
            this.requirePermission("storage:namespaced");
            const key = readKey(envelope.params);
            reply(true, (await this.options.storage.get(key)) ?? null);
            return;
          }
          case "storage.set": {
            this.requirePermission("storage:namespaced");
            const params = (envelope.params ?? {}) as Record<string, unknown>;
            const key = readKey(params);
            await this.options.storage.set(key, params.value);
            reply(true, null);
            return;
          }
          case "storage.delete": {
            this.requirePermission("storage:namespaced");
            await this.options.storage.delete(readKey(envelope.params));
            reply(true, null);
            return;
          }
          case "storage.keys": {
            this.requirePermission("storage:namespaced");
            reply(true, await this.options.storage.keys());
            return;
          }
          case "log": {
            const params = (envelope.params ?? {}) as Record<string, unknown>;
            const level = String(params.level ?? "info");
            const message = String(params.message ?? "");
            if (level === "error") this.options.log.error(message);
            else if (level === "warn") this.options.log.warn(message);
            else if (level === "debug") this.options.log.debug(message);
            else this.options.log.info(message);
            reply(true, null);
            return;
          }
          default:
            reply(false, `未知方法：${envelope.method}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.options.log.warn(`沙箱请求被拒绝（${envelope.method}）：${message}`);
        reply(false, message);
      }
    })();
  }

  private requirePermission(permission: PluginPermission): void {
    if (!this.options.granted.has(permission)) {
      throw new Error(`插件未获得权限：${permission}`);
    }
  }
}

function readKey(params: unknown): string {
  const key = (params as Record<string, unknown> | undefined)?.key;
  if (typeof key !== "string" || !key) throw new Error("storage 调用缺少 key");
  if (key.length > 128) throw new Error("storage key 过长（>128）");
  return key;
}
