import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import { fileURLToPath, URL } from "node:url";

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  // 安全加固（P3）：开发/预览默认只绑定本机回环地址。
  // 旧配置绑定 0.0.0.0 + allowedHosts: true，会把 AI 配置页（含密钥输入）暴露到局域网。
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
  },
  build: {
    target: "es2022",
    // 生产不发布 sourcemap（旧配置发布 2.1MB map，占产物体积 80%）
    sourcemap: false,
    // 恢复默认量级的告警阈值（此前 1500 会掩盖真实的大 chunk 警告）
    chunkSizeWarningLimit: 600,
  },
  worker: {
    format: "es",
  },
});
