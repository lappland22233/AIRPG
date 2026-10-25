import type { RequestLog } from "@/types/ai";

/** Total serialized request-log budget for this browser profile. */
export const REQUEST_LOG_STORAGE_LIMIT_BYTES = 20 * 1024 * 1024;

const encoder = new TextEncoder();

export function requestLogSizeBytes(log: RequestLog): number {
  return encoder.encode(JSON.stringify(log)).byteLength;
}

/** Preserve full diagnostics unless a single record alone exceeds the total budget. */
export function fitRequestLogWithinBytes(log: RequestLog, maxBytes = REQUEST_LOG_STORAGE_LIMIT_BYTES): RequestLog {
  let fitted = structuredClone(log);
  if (requestLogSizeBytes(fitted) <= maxBytes || !fitted.diagnostics) return fitted;

  fitted.diagnostics.truncated = true;
  while (requestLogSizeBytes(fitted) > maxBytes) {
    const fields: Array<{ size: number; get: () => string; set: (value: string) => void }> = [
      ...fitted.diagnostics.prompt.map((message, index) => ({
        size: encoder.encode(message.content).byteLength,
        get: () => fitted.diagnostics!.prompt[index].content,
        set: (value: string) => { fitted.diagnostics!.prompt[index].content = value; },
      })),
      {
        size: encoder.encode(fitted.diagnostics.responseText).byteLength,
        get: () => fitted.diagnostics!.responseText,
        set: (value: string) => { fitted.diagnostics!.responseText = value; },
      },
      {
        size: encoder.encode(fitted.diagnostics.localParse).byteLength,
        get: () => fitted.diagnostics!.localParse,
        set: (value: string) => { fitted.diagnostics!.localParse = value; },
      },
    ].sort((a, b) => b.size - a.size);
    const largest = fields[0];
    if (!largest || largest.size === 0) break;

    const current = largest.get();
    let low = 0;
    let high = Math.floor(current.length / 2);
    let prefix = "";
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = current.slice(0, mid);
      if (encoder.encode(candidate).byteLength <= Math.floor(largest.size / 2)) {
        prefix = candidate;
        low = mid + 1;
      } else high = mid - 1;
    }
    largest.set(prefix);
  }
  return fitted;
}
