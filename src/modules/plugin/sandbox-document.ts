import { SANDBOX_PROTOCOL } from "./sandbox-bridge";
import bootstrapUrl from "./sandbox-bootstrap.js?url";

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** srcdoc 使用宿主 CSP 允许的同源外部模块，不再注入会被 script-src 拦截的内联脚本。 */
export function buildSandboxDocument(channel: string, entry: string): string {
  const attrs = [
    ["data-protocol", SANDBOX_PROTOCOL],
    ["data-channel", channel],
    ["data-entry", entry],
  ].map(([name, value]) => `${name}="${escapeAttribute(value)}"`).join(" ");
  return `<!doctype html><html><head><meta charset="utf-8"><title>worldloom plugin sandbox</title></head><body ${attrs}><script type="module" src="${escapeAttribute(bootstrapUrl)}"></script></body></html>`;
}
