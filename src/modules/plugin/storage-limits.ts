/** Limits shared by normal plugin writes and portable save import/export. */
export const PLUGIN_DATA_LIMITS = {
  maxPlugins: 50,
  maxKeysPerPlugin: 200,
  maxTotalKeys: 2000,
  maxKeyLength: 128,
  maxValueBytes: 64 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
};

const encoder = new TextEncoder();

export function pluginDataSize(value: unknown): number {
  const serialized = JSON.stringify(value ?? null);
  if (!serialized) return 0;
  return encoder.encode(serialized).byteLength;
}

export function assertPluginWorldLimit(rows: readonly { pluginId: string; value: unknown }[], pluginId: string): void {
  if (new Set(rows.map((row) => row.pluginId)).size > PLUGIN_DATA_LIMITS.maxPlugins ||
      rows.length > PLUGIN_DATA_LIMITS.maxTotalKeys ||
      rows.filter((row) => row.pluginId === pluginId).length > PLUGIN_DATA_LIMITS.maxKeysPerPlugin ||
      rows.reduce((size, row) => size + pluginDataSize(row.value), 0) > PLUGIN_DATA_LIMITS.maxTotalBytes) {
    throw new Error("插件数据超过存档导入限额");
  }
}
