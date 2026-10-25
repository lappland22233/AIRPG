export const LOCAL_STORAGE_UPDATED_EVENT = "worldloom:local-storage-updated";

export function notifyLocalStorageUpdated(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCAL_STORAGE_UPDATED_EVENT));
}
