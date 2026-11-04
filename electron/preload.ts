import { contextBridge, ipcRenderer } from "electron";

export interface ElectronBridge {
  isElectron: boolean;
  platform: string;
  getVersion: () => Promise<string>;
  openExternal: (url: string) => Promise<void>;
  openUserDataFolder: () => Promise<string>;
  minimize: () => Promise<void>;
  maximize: () => Promise<void>;
  close: () => Promise<void>;
  isMaximized: () => Promise<boolean>;
}

const electronAPI: ElectronBridge = {
  isElectron: true,
  platform: process.platform,
  getVersion: () => ipcRenderer.invoke("app:version"),
  openExternal: (url: string) => ipcRenderer.invoke("app:openExternal", url),
  openUserDataFolder: () => ipcRenderer.invoke("app:openUserDataFolder"),
  minimize: () => ipcRenderer.invoke("window:minimize"),
  maximize: () => ipcRenderer.invoke("window:maximize"),
  close: () => ipcRenderer.invoke("window:close"),
  isMaximized: () => ipcRenderer.invoke("window:isMaximized"),
};

contextBridge.exposeInMainWorld("electronAPI", electronAPI);

