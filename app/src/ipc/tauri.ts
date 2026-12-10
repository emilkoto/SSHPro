import { Channel, invoke } from "@tauri-apps/api/core";
import type { Backend } from "./backend";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { SessionEvent, SyncStatus, UpdateEvent } from "./types";

function sessionChannel(onEvent: (event: SessionEvent) => void): Channel<SessionEvent> {
  const channel = new Channel<SessionEvent>();
  channel.onmessage = onEvent;
  return channel;
}

/** Solo dentro de Tauri; fuera, este módulo se importa pero no se usa. */
function currentLabel(): string {
  try {
    return getCurrentWebviewWindow().label;
  } catch {
    return "main";
  }
}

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
  keyAdd: (team_id, name, private_key, public_key) =>
    invoke("key_add", { team_id, name, private_key, public_key }),
  keyGenerate: (team_id, name, algorithm, passphrase, keep_passphrase) =>
    invoke("key_generate", { team_id, name, algorithm, passphrase, keep_passphrase }),
  keySetPassphrase: (id, passphrase) => invoke("key_set_passphrase", { id, passphrase }),
  keySetPublic: (id, public_key) => invoke("key_set_public", { id, public_key }),
  keyDelete: (id) => invoke("key_delete", { id }),

  hostSetCategory: (id, category_id) => invoke("host_set_category", { id, category_id }),
  hostDuplicate: (id, name) => invoke("host_duplicate", { id, name }),
  hostPublish: (id, team_id) => invoke("host_publish", { id, team_id }),

  exportVault: (team_id, password) => invoke("export_vault", { team_id, password }),
  importPick: () => invoke("import_pick"),
  importVault: (path, team_id, password) => invoke("import_vault", { path, team_id, password }),
  appSetLanguage: (language) => invoke("app_set_language", { language }),

  sessionOpen: (request, onEvent) =>
    invoke("session_open", { request, on_event: sessionChannel(onEvent) }),
  sessionWrite: (session_id, data) => invoke("session_write", { session_id, data }),
  sessionResize: (session_id, cols, rows) => invoke("session_resize", { session_id, cols, rows }),
  sessionClose: (session_id) => invoke("session_close", { session_id }),
  sessionAnswerHostKey: (session_id, accept) =>
    invoke("session_answer_host_key", { session_id, accept }),
  sessionAnswerSecret: (session_id, secret, remember) =>
    invoke("session_answer_secret", { session_id, secret, remember }),

  sessionDetach: (session_id) => invoke("session_detach", { session_id }),
  sessionAttach: (session_id, onEvent) =>
    invoke("session_attach", { session_id, on_event: sessionChannel(onEvent) }),

  windowLabel: currentLabel(),
  windowList: () => invoke("window_list"),
  windowSetTitle: (title) => invoke("window_set_title", { title }),
  windowOpen: (tab, at) => invoke("window_open", { tab, at }),
  windowTakeTab: () => invoke("window_take_tab"),
  windowSendTab: (label, tab) => invoke("window_send_tab", { label, tab }),
  windowClose: () => invoke("window_close"),
  windowReady: () => invoke("window_ready"),
  mobileBackground: () => invoke("mobile_background"),
  mobileSessions: (count, title, text) => invoke("mobile_sessions", { count, title, text }),
  tabDrag: (point, done) => invoke("tab_drag", { x: point.x, y: point.y, done }),

  sftpList: (session_id, path) => invoke("sftp_list", { session_id, path }),
  sftpMkdir: (session_id, path) => invoke("sftp_mkdir", { session_id, path }),
  sftpRename: (session_id, from, to) => invoke("sftp_rename", { session_id, from, to }),
  sftpDelete: (session_id, path) => invoke("sftp_delete", { session_id, path }),
  sftpUpload: (session_id, local_paths, remote_dir) =>
    invoke("sftp_upload", { session_id, local_paths, remote_dir }),
  sftpPickUpload: (session_id, remote_dir) =>
    invoke("sftp_pick_upload", { session_id, remote_dir }),
  sftpDownload: (session_id, remote_paths) =>
    invoke("sftp_download", { session_id, remote_paths }),
  sftpCancel: (session_id, transfer_id) => invoke("sftp_cancel", { session_id, transfer_id }),
  sftpReadText: (session_id, path) => invoke("sftp_read_text", { session_id, path }),
  sftpWriteText: (session_id, path, content) =>
    invoke("sftp_write_text", { session_id, path, content }),
  sftpDownloadTo: (session_id, remote_paths, local_dir) =>
    invoke("sftp_download_to", { session_id, remote_paths, local_dir }),

  localHome: () => invoke("local_home"),
  localRoots: () => invoke("local_roots"),
  localList: (path) => invoke("local_list", { path }),

  updateCheck: () => invoke("update_check"),
  updateInstall: (onEvent) => {
    const channel = new Channel<UpdateEvent>();
    channel.onmessage = onEvent;
    return invoke("update_install", { on_event: channel });
  },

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
  // `listen` recibe también lo emitido a todas las ventanas; `tab_incoming` va dirigido a una.
  onTabIncoming: (cb) =>
    getCurrentWebviewWindow().listen<unknown>("tab_incoming", (e) => cb(e.payload)),
  onMenuCommand: (cb) =>
    getCurrentWebviewWindow().listen<string>("menu_command", (e) => cb(e.payload)),
  onTabDragTarget: (cb) => listen<string | null>("tab_drag_target", (e) => cb(e.payload)),
};
