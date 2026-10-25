/**
 * 外链插件沙箱协议（宿主侧与沙箱侧共用的信封定义与校验，P1-6）。
 *
 * 信封是**双向对称**的：
 * - 宿主 → 沙箱：`from: "host"`，`kind: "request"`（setup / teardown / invoke）；
 * - 沙箱 → 宿主：`from: "sandbox"`，`kind: "request"`（register / storage.* / log）或 `kind: "event"`（ready）；
 * - 双向应答：`kind: "reply"`，`ok` 决定 `result` 还是 `error`。
 *
 * 校验是纯函数（不依赖 DOM），因此可以在单元测试里直接验证越权与畸形消息被拒。
 */

export const SANDBOX_PROTOCOL = "worldloom-plugin-sandbox/1";

/** 宿主支持被沙箱调用的方法（宿主侧逐调用做权限检查） */
export type SandboxRequestMethod =
  | "register"
  | "storage.get"
  | "storage.set"
  | "storage.delete"
  | "storage.keys"
  | "log";

/** 宿主可以回调沙箱的方法 */
export type SandboxInvokeMethod = "hook.narrative";

/** 宿主 → 沙箱的方法 */
export type HostRequestMethod = "setup" | "teardown" | "invoke";

export interface SandboxEnvelope {
  protocol: string;
  /** 会话标识（每个插件实例一个），防止跨实例串扰 */
  channel: string;
  from: "host" | "sandbox";
  kind: "request" | "reply" | "event";
  id: number;
  method: string;
  params?: unknown;
  ok?: boolean;
  result?: unknown;
  error?: string;
}

const HOST_REQUEST_METHODS: ReadonlySet<string> = new Set(["setup", "teardown", "invoke"]);
const SANDBOX_REQUEST_METHODS: ReadonlySet<string> = new Set<SandboxRequestMethod>([
  "register",
  "storage.get",
  "storage.set",
  "storage.delete",
  "storage.keys",
  "log",
]);

/** 信封结构校验（不含来源窗口校验，后者由宿主比对 event.source） */
export function isSandboxEnvelope(value: unknown): value is SandboxEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  if (e.protocol !== SANDBOX_PROTOCOL) return false;
  if (typeof e.channel !== "string" || !e.channel) return false;
  if (e.from !== "host" && e.from !== "sandbox") return false;
  if (e.kind !== "request" && e.kind !== "reply" && e.kind !== "event") return false;
  if (typeof e.id !== "number" || !Number.isFinite(e.id)) return false;
  if (typeof e.method !== "string" || !e.method) return false;
  if (e.kind === "reply" && typeof e.ok !== "boolean") return false;
  return true;
}

export interface EnvelopeValidation {
  ok: boolean;
  error?: string;
}

/**
 * 方向 + 方法白名单 + 载荷上限校验。
 * `receivedBy` 是**接收方**：宿主收到消息时传 "host"（期望 `from === "sandbox"`），
 * 沙箱侧收到消息时传 "sandbox"。方法白名单随接收方切换，未知方法一律拒绝
 * （沙箱不得调用宿主未开放的能力）。
 */
export function validateEnvelope(
  envelope: SandboxEnvelope,
  receivedBy: "host" | "sandbox",
  maxPayloadBytes = 256 * 1024,
): EnvelopeValidation {
  const expectedFrom = receivedBy === "host" ? "sandbox" : "host";
  if (envelope.from !== expectedFrom) {
    return { ok: false, error: `消息方向不合法：收到来自 ${envelope.from} 的消息，期望 ${expectedFrom}` };
  }
  if (envelope.kind === "request") {
    const allowed = receivedBy === "host" ? SANDBOX_REQUEST_METHODS : HOST_REQUEST_METHODS;
    if (!allowed.has(envelope.method)) {
      return { ok: false, error: `未知或未授权的方法：${envelope.method}` };
    }
  }
  const size = payloadSize(envelope.params);
  if (size > maxPayloadBytes) {
    return { ok: false, error: `载荷过大：${size} > ${maxPayloadBytes} 字节` };
  }
  return { ok: true };
}

/** 载荷字节数（JSON 序列化长度；无法序列化视为超限） */
export function payloadSize(value: unknown): number {
  if (value === undefined) return 0;
  try {
    const json = JSON.stringify(value);
    return json ? json.length : 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** 声明式扩展点注册（沙箱 → 宿主；只有可序列化数据，不含函数） */
export interface SandboxRegistration {
  kind: "formula" | "worldTemplate" | "narrativeHook";
  target: string;
  descriptor: Record<string, unknown>;
}

const SANDBOX_REGISTRATION_KINDS: ReadonlySet<string> = new Set(["formula", "worldTemplate", "narrativeHook"]);

export function parseRegistration(params: unknown): SandboxRegistration | null {
  if (!params || typeof params !== "object") return null;
  const p = params as Record<string, unknown>;
  if (typeof p.kind !== "string" || !SANDBOX_REGISTRATION_KINDS.has(p.kind)) return null;
  if (typeof p.target !== "string" || !p.target) return null;
  if (!p.descriptor || typeof p.descriptor !== "object" || Array.isArray(p.descriptor)) return null;
  return { kind: p.kind as SandboxRegistration["kind"], target: p.target, descriptor: p.descriptor as Record<string, unknown> };
}

/** 沙箱回调入参（宿主 → 沙箱） */
export interface SandboxHookInvoke {
  hookId: string;
  payload: Record<string, unknown>;
}

export function parseHookInvoke(params: unknown): SandboxHookInvoke | null {
  if (!params || typeof params !== "object") return null;
  const p = params as Record<string, unknown>;
  if (typeof p.hookId !== "string" || !p.hookId) return null;
  if (!p.payload || typeof p.payload !== "object") return null;
  return { hookId: p.hookId, payload: p.payload as Record<string, unknown> };
}
