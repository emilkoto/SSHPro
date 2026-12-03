import { Channel, invoke } from "@tauri-apps/api/core";
import type { Backend } from "./backend";
import { listen } from "@tauri-apps/api/event";
import type { SessionEvent, SyncStatus } from "./types";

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

  keyImport: (team_id) => invoke("key_import", { team_id }),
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

  accountGet: () => invoke("account_get"),
  serversSet: (servers) => invoke("servers_set", { servers }),
  serverCheck: (url) => invoke("server_check", { url }),
  accountRegister: (email, password, invite_token) =>
    invoke("account_register", { email, password, invite_token }),
  accountLogin: (email, password) => invoke("account_login", { email, password }),
  accountLogout: (force) => invoke("account_logout", { force }),

  accountSetPassword: (current_password, new_password) =>
    invoke("account_set_password", { current_password, new_password }),

  syncStatus: () => invoke("sync_status"),
  syncNow: () => invoke("sync_now"),

  teamCreate: (name) => invoke("team_create", { name }),
  teamRename: (id, name) => invoke("team_rename", { id, name }),
  teamMembers: (team_id) => invoke("team_members", { team_id }),
  teamAddMember: (team_id, email, role) => invoke("team_add_member", { team_id, email, role }),
  teamRemoveMember: (team_id, user_id) => invoke("team_remove_member", { team_id, user_id }),
  teamSetRole: (team_id, user_id, role) => invoke("team_set_role", { team_id, user_id, role }),
  teamDelete: (id) => invoke("team_delete", { id }),
  inviteCreate: (email) => invoke("invite_create", { email }),

  adminUsers: () => invoke("admin_users"),
  adminUserCreate: (email, password, is_server_admin, teams) =>
    invoke("admin_user_create", { email, password, is_server_admin, teams }),
  adminUserUpdate: (user_id, disabled, is_server_admin) =>
    invoke("admin_user_update", { user_id, disabled, is_server_admin }),
  adminUserReset: (user_id, password, teams) =>
    invoke("admin_user_reset", { user_id, password, teams }),

  onSyncStatus: (cb) => listen<SyncStatus>("sync_status", (e) => cb(e.payload)),
  onVaultChanged: (cb) => listen("vault_changed", () => cb()),
};
