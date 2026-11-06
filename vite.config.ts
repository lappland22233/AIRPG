import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import electron from "vite-plugin-electron/simple";
import { fileURLToPath, URL } from "node:url";

export default defineConfig(({ mode }) => {
  const isElectron = mode === "electron" || process.env.ELECTRON === "true";

  return {
    // Electron 用 file:// 加载，必须相对路径；Web 用 HTML5 History 路由，
    // 相对路径会让深层路由（/game/:id/character）reload 时资源 404。
    base: isElectron ? "./" : "/",
    plugins: [
      vue(),
      ...(isElectron
        ? [
            electron({
              main: {
                entry: "electron/main.ts",
              },
              preload: {
                input: "electron/preload.ts",
              },
            }),
          ]
        : []),
    ],
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src", import.meta.url)),
      },
    },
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
      sourcemap: false,
      chunkSizeWarningLimit: 800,
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (id.includes("@lucide/vue") || id.includes("lucide-vue-next")) {
              return "icons";
            }
            if (id.includes("node_modules/vue/") || id.includes("node_modules/@vue/")) {
              return "vendor-vue";
            }
            if (id.includes("node_modules/pinia") || id.includes("node_modules/vue-router")) {
              return "framework";
            }
          },
        },
      },
    },
    worker: {
      format: "es",
    },
  };
});
