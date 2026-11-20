/**
 * 存储这项能力本身：把会话日志交给别人用。
 */
import type { Plugin } from "../harness/assembly";
import { createStorage, type Storage, type StorageBackend } from "./session";

export type { Session, SessionEvent, SessionSummary, Storage, StorageBackend } from "./session";

/** 挂上之后，`storage` 这个名字就能开会话、读会话。 */
export function storageCapability(backend: StorageBackend): Plugin {
  return {
    install(host) {
      const storage: Storage = createStorage(backend);
      host.provide("storage", storage);
    },
  };
}
