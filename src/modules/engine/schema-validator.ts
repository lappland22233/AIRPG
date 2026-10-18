/**
 * 自研最小 JSON Schema 校验器（不引入 ajv）。
 * 支持：type / properties / required / items / enum / minimum / maximum /
 * minLength / maxLength / additionalProperties。
 */

import type { JsonSchema } from "@/types";

export interface SchemaValidationResult {
  ok: boolean;
  errors: string[];
}

export function validateAgainstSchema(value: unknown, schema: JsonSchema, path = "$"): SchemaValidationResult {
  const errors: string[] = [];

  const check = (v: unknown, s: JsonSchema, p: string): void => {
    switch (s.type) {
      case "object": {
        if (typeof v !== "object" || v === null || Array.isArray(v)) {
          errors.push(`${p}: 期望对象`);
          return;
        }
        const record = v as Record<string, unknown>;
        for (const key of s.required ?? []) {
          if (!(key in record)) errors.push(`${p}: 缺少必填字段 "${key}"`);
        }
        for (const [key, propSchema] of Object.entries(s.properties ?? {})) {
          // `undefined` 视为「未提供」：UI/条款常把可选字段显式传成 undefined，
          // 旧实现会判成类型不符（报「期望数字/期望数组」），随后整条行动被拒
          if (key in record && record[key] !== undefined) check(record[key], propSchema, `${p}.${key}`);
        }
        if (s.additionalProperties === false) {
          for (const key of Object.keys(record)) {
            if (!(s.properties && key in s.properties)) errors.push(`${p}: 不允许的额外字段 "${key}"`);
          }
        }
        break;
      }
      case "array": {
        if (!Array.isArray(v)) {
          errors.push(`${p}: 期望数组`);
          return;
        }
        if (s.items) v.forEach((item, i) => check(item, s.items!, `${p}[${i}]`));
        break;
      }
      case "string": {
        if (typeof v !== "string") {
          errors.push(`${p}: 期望字符串`);
          return;
        }
        if (s.minLength !== undefined && v.length < s.minLength) errors.push(`${p}: 长度小于 ${s.minLength}`);
        if (s.maxLength !== undefined && v.length > s.maxLength) errors.push(`${p}: 长度大于 ${s.maxLength}`);
        break;
      }
      case "number":
      case "integer": {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          errors.push(`${p}: 期望数字`);
          return;
        }
        if (s.type === "integer" && !Number.isInteger(v)) errors.push(`${p}: 期望整数`);
        break;
      }
      case "boolean": {
        if (typeof v !== "boolean") errors.push(`${p}: 期望布尔值`);
        break;
      }
    }
    if (s.enum && !s.enum.includes(v as string)) {
      errors.push(`${p}: 取值必须是 ${JSON.stringify(s.enum)} 之一`);
    }
    if (typeof v === "number") {
      if (s.minimum !== undefined && v < s.minimum) errors.push(`${p}: 小于最小值 ${s.minimum}`);
      if (s.maximum !== undefined && v > s.maximum) errors.push(`${p}: 大于最大值 ${s.maximum}`);
    }
  };

  check(value, schema, path);
  return { ok: errors.length === 0, errors };
}
