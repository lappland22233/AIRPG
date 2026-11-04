import { app, BrowserWindow, shell, ipcMain } from "electron";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// 保持单实例互斥锁，防止多开造成 IndexedDB 冲突
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  const iconPath = path.join(__dirname, "../build/icon.png");

  const preloadPath = [
    path.join(__dirname, "preload.mjs"),
    path.join(__dirname, "preload.js"),
    path.join(__dirname, "preload.cjs"),
  ].find((p) => fs.existsSync(p)) ?? path.join(__dirname, "preload.mjs");

  mainWindow = new BrowserWindow({
    title: "Worldloom Engine · 织世引擎",
    width: 1280,
    height: 820,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: "#0f172a",
    autoHideMenuBar: true,
    show: false, // 准备好后再展示，避免白屏闪烁
    icon: iconPath,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 解除浏览器 CORS 限制：允许直连任意配置的 AI 端点及本地 Ollama / LM Studio
      webSecurity: false,
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  // 拦截外部链接在系统默认浏览器中打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http:") || url.startsWith("https:")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  // 加载页面：开发环境加载 dev server，生产环境加载离线打包产物
  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void mainWindow.loadURL(devServerUrl);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.whenReady().then(() => {
  // 注册 IPC 原生接口
  ipcMain.handle("app:version", () => app.getVersion());
  ipcMain.handle("app:openExternal", async (_e, url: string) => {
    if (url.startsWith("http:") || url.startsWith("https:")) {
      await shell.openExternal(url);
    }
  });
  ipcMain.handle("app:openUserDataFolder", async () => {
    return shell.openPath(app.getPath("userData"));
  });
  ipcMain.handle("window:minimize", () => mainWindow?.minimize());
  ipcMain.handle("window:maximize", () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow.maximize();
    }
  });
  ipcMain.handle("window:close", () => mainWindow?.close());
  ipcMain.handle("window:isMaximized", () => mainWindow?.isMaximized() ?? false);

  createWindow();
});
