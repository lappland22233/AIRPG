/** Limits shared by normal plugin writes and portable save import/export. */
export const PLUGIN_DATA_LIMITS = {
  maxPlugins: 50,
  maxKeysPerPlugin: 200,
  maxTotalKeys: 2000,
  maxKeyLength: 128,
  maxValueBytes: 64 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
};

export function pluginDataSize(value: unknown): number {
  const serialized = JSON.stringify(value ?? null);
  return serialized ? serialized.length : 0;
}
