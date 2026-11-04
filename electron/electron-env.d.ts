import type { ElectronBridge } from "./preload";

declare global {
  interface Window {
    electronAPI?: ElectronBridge;
  }
}

export {};

