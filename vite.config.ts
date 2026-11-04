import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import electron from "vite-plugin-electron/simple";
import { fileURLToPath, URL } from "node:url";

export default defineConfig(({ mode }) => {
  const isElectron = mode === "electron" || process.env.ELECTRON === "true";

  return {
    base: "./",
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
      chunkSizeWarningLimit: 600,
    },
    worker: {
      format: "es",
    },
  };
});
