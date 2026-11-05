import { SANDBOX_PROTOCOL } from "./sandbox-bridge";
import bootstrapUrl from "./sandbox-bootstrap.js?url";

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** 普通脚本无需 CORS：沙箱是 opaque origin，模块脚本请求同源资源仍会被浏览器拦截。 */
export function buildSandboxDocument(channel: string, entry: string): string {
  const attrs = [
    ["data-protocol", SANDBOX_PROTOCOL],
    ["data-channel", channel],
    ["data-entry", entry],
  ].map(([name, value]) => `${name}="${escapeAttribute(value)}"`).join(" ");
  return `<!doctype html><html><head><meta charset="utf-8"><title>worldloom plugin sandbox</title></head><body ${attrs}><script src="${escapeAttribute(bootstrapUrl)}"></script></body></html>`;
}
