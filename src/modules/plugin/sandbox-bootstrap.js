const body = document.body;
const PROTOCOL = body.dataset.protocol;
const CHANNEL = body.dataset.channel;
const ENTRY = body.dataset.entry;
const SUPPORTED_KINDS = ["formula", "worldTemplate", "narrativeHook"];
let granted = [];
let plugin = null;
let seq = 0;
const handlers = new Map();
const pending = new Map();
let port = null;

// 初始 ready 握手经 window.postMessage（校验 event.source === parent）
const postViaWindow = (envelope) => parent.postMessage(Object.assign({ protocol: PROTOCOL, channel: CHANNEL }, envelope), "*");
// 建立 MessageChannel 后全部经 port 通信（消除 "*" 广播）
const post = (envelope) => {
  const msg = Object.assign({ protocol: PROTOCOL, channel: CHANNEL }, envelope);
  if (port) port.postMessage(msg);
  else postViaWindow(envelope);
};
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
const storageFor = (worldId) => ({
  get: (key) => call("storage.get", { key, ...(worldId ? { worldId } : {}) }),
  set: (key, value) => call("storage.set", { key, value, ...(worldId ? { worldId } : {}) }),
  delete: (key) => call("storage.delete", { key, ...(worldId ? { worldId } : {}) }),
  keys: () => call("storage.keys", worldId ? { worldId } : {}),
});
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
  storage: Object.assign(storageFor(undefined), { forWorld: (worldId) => storageFor(String(worldId)) }),
  log: {
    debug: (m, d) => void post({ from: "sandbox", kind: "request", id: ++seq, method: "log", params: { level: "debug", message: String(m), detail: d } }),
    info: (m, d) => void post({ from: "sandbox", kind: "request", id: ++seq, method: "log", params: { level: "info", message: String(m), detail: d } }),
    warn: (m, d) => void post({ from: "sandbox", kind: "request", id: ++seq, method: "log", params: { level: "warn", message: String(m), detail: d } }),
    error: (m, d) => void post({ from: "sandbox", kind: "request", id: ++seq, method: "log", params: { level: "error", message: String(m), detail: d } }),
  },
};
const reply = (id, method, ok, payload) => post(Object.assign({ from: "sandbox", kind: "reply", id, method, ok }, ok ? { result: payload } : { error: String(payload) }));

// 处理来自 port 或 window 的消息
function handleMessage(data) {
  if (!data || data.protocol !== PROTOCOL || data.channel !== CHANNEL || data.from !== "host") return;
  if (data.kind === "reply") {
    const callState = pending.get(data.id);
    if (!callState) return;
    pending.delete(data.id);
    if (data.ok) callState.resolve(data.result);
    else callState.reject(new Error(data.error || "沙箱调用失败"));
    return;
  }
  if (data.kind !== "request") return;
  const run = async () => {
    if (data.method === "setup") {
      granted = (data.params && data.params.permissions) || [];
      const mod = await import(ENTRY);
      plugin = mod.default || mod;
      if (!plugin || typeof plugin.setup !== "function") throw new Error("插件入口必须导出 setup(api)");
      const manifest = plugin.manifest || mod.manifest;
      if (manifest && (manifest.id !== data.params.pluginId || manifest.version !== data.params.version)) {
        throw new Error("沙箱插件导出的 manifest 与已确认的 ID 或版本不一致");
      }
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
  run().then((result) => reply(data.id, data.method, true, result === undefined ? null : result), (error) => reply(data.id, data.method, false, error && error.message ? error.message : error));
}

// 监听宿主转移的 MessageChannel port（消除 "*" 广播）
window.addEventListener("message", (event) => {
  // 校验来源：必须来自 parent（过渡期安全校验）
  if (event.source !== parent) return;
  const data = event.data;
  // port-transfer 消息：宿主建立 MessageChannel 后转移 port2
  if (data && data.type === "port-transfer" && data.protocol === PROTOCOL && data.channel === CHANNEL && event.ports && event.ports.length > 0) {
    port = event.ports[0];
    port.onmessage = (e) => handleMessage(e.data);
    return;
  }
  // 兼容：port 建立前仍可能收到 window.postMessage 的宿主消息
  if (!port) handleMessage(data);
});

// 发送 ready（经 window.postMessage，宿主校验 event.source 后建立 MessageChannel）
postViaWindow({ from: "sandbox", kind: "event", id: 0, method: "ready" });
