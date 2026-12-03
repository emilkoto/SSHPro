import { Channel, invoke } from "@tauri-apps/api/core";
import type { Backend } from "./backend";
import type { SessionEvent } from "./types";

// Las claves de argumentos se envían exactamente como en docs/ipc.md (snake_case).
export const tauriBackend: Backend = {
  isMock: false,

  appInfo: () => invoke("app_info"),
  vaultGet: () => invoke("vault_get"),
  hostSave: (host) => invoke("host_save", { host }),
  hostDelete: (id) => invoke("host_delete", { id }),
  hostForgetPassword: (id) => invoke("host_forget_password", { id }),
  categorySave: (category) => invoke("category_save", { category }),
  categoryDelete: (id) => invoke("category_delete", { id }),

  keyImport: () => invoke("key_import"),
  keyRename: (id, name) => invoke("key_rename", { id, name }),
  keyForgetPassphrase: (id) => invoke("key_forget_passphrase", { id }),
  keyDelete: (id) => invoke("key_delete", { id }),

  sessionOpen: (request, onEvent) => {
    const channel = new Channel<SessionEvent>();
    channel.onmessage = onEvent;
    return invoke("session_open", { request, on_event: channel });
  },
  sessionWrite: (session_id, data) => invoke("session_write", { session_id, data }),
  sessionResize: (session_id, cols, rows) => invoke("session_resize", { session_id, cols, rows }),
  sessionClose: (session_id) => invoke("session_close", { session_id }),
  sessionAnswerHostKey: (session_id, accept) =>
    invoke("session_answer_host_key", { session_id, accept }),
  sessionAnswerSecret: (session_id, secret, remember) =>
    invoke("session_answer_secret", { session_id, secret, remember }),
};
