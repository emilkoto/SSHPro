// Textos y validación de cuenta, teams y sincronización.
import { getLanguage, t } from "./i18n";
import type { Role, SyncState, SyncStatus, Team } from "./ipc";

/** Mínimo que exige el núcleo (docs/ipc.md). */
export const MIN_PASSWORD = 10;

const ROLE_KEY = {
  admin: "role.admin",
  member: "role.member",
  readonly: "role.readonly",
} as const satisfies Record<Role, string>;

export const roleLabel = (role: Role): string => t(ROLE_KEY[role]);

export const teamSubtitle = (team: Team): string =>
  team.personal ? t("teams.personal") : roleLabel(team.role);

const SYNC_KEY = {
  local: "sync.local",
  syncing: "sync.syncing",
  synced: "sync.synced",
  offline: "sync.offline",
  error: "sync.error",
} as const satisfies Record<SyncState, string>;

export function syncLabel(s: SyncStatus): string {
  if (s.state === "offline" && s.pending > 0) return t("sync.offlinePending", { count: s.pending });
  return t(SYNC_KEY[s.state]);
}

export function validEmail(text: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text.trim());
}

/** URL `http(s)://` normalizada (sin barra final), o null si no es válida. */
export function parseServerUrl(text: string): string | null {
  try {
    const u = new URL(text.trim());
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
    return u.href.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export const isInsecureUrl = (url: string): boolean => /^http:\/\//i.test(url.trim());

/** "hace 3 minutos" / "3 minutes ago" a partir de segundos Unix. */
export function relativeTime(unixSeconds: number, nowMs = Date.now()): string {
  const seconds = Math.max(0, Math.round(nowMs / 1000 - unixSeconds));
  if (seconds < 45) return t("time.justNow");
  const relative = new Intl.RelativeTimeFormat(getLanguage(), { numeric: "always" });
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return relative.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return relative.format(-hours, "hour");
  return relative.format(-Math.round(hours / 24), "day");
}

/** Fecha legible de un texto ISO; si no se entiende, el texto tal cual. */
export function formatDate(iso: string, withTime = false): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(getLanguage(), withTime ? { dateStyle: "medium", timeStyle: "short" } : { dateStyle: "medium" });
}

/** Sin caracteres que se confundan al dictarlos (0/O, 1/I). 32 símbolos: sin sesgo al reducir un byte. */
const TEMP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Contraseña temporal aleatoria: 4 grupos de 5 caracteres (100 bits). */
export function generateTempPassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let out = "";
  bytes.forEach((b, i) => {
    if (i > 0 && i % 5 === 0) out += "-";
    out += TEMP_ALPHABET[b % TEMP_ALPHABET.length];
  });
  return out;
}

export const sameEmail = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.trim().toLowerCase() === b.trim().toLowerCase();
