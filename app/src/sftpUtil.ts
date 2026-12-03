// Utilidades del explorador SFTP: rutas remotas (siempre POSIX), formatos y
// detección de archivos de texto.
import type { FileEntry } from "./ipc";

export const parentPath = (path: string): string => {
  if (path === "/" || path === "") return "/";
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed.slice(0, trimmed.lastIndexOf("/")) || "/";
};

export const joinPath = (dir: string, name: string): string =>
  dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;

export const baseName = (path: string): string => {
  const trimmed = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || "/";
};

/** Migas de una ruta absoluta: [{ name: "/", path: "/" }, { name: "home", path: "/home" }…] */
export function pathSegments(path: string): { name: string; path: string }[] {
  const out = [{ name: "/", path: "/" }];
  let acc = "";
  for (const part of path.split("/").filter(Boolean)) {
    acc += `/${part}`;
    out.push({ name: part, path: acc });
  }
  return out;
}

const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** Tamaño legible en unidades binarias: "1,2 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toLocaleString("es", { maximumFractionDigits: digits, minimumFractionDigits: 0 })} ${UNITS[unit]}`;
}

const dateFormat = new Intl.DateTimeFormat("es", { day: "2-digit", month: "short", year: "numeric" });
const timeFormat = new Intl.DateTimeFormat("es", {
  day: "2-digit",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
});

/** Fecha corta: con hora si es de los últimos seis meses, con año si no (como `ls -l`). */
export function formatModified(seconds: number | null): string {
  if (seconds === null) return "—";
  const date = new Date(seconds * 1000);
  const recent = Math.abs(Date.now() - date.getTime()) < 182 * 86400_000;
  return (recent ? timeFormat : dateFormat).format(date);
}

/** Bits de modo Unix como `rwxr-xr-x` (con setuid, setgid y sticky). */
export function formatPermissions(mode: number | null): string {
  if (mode === null) return "—";
  const chars = "rwxrwxrwx".split("").map((c, i) => (mode & (1 << (8 - i)) ? c : "-"));
  const special = (bit: number, pos: number, letter: string) => {
    if (!(mode & bit)) return;
    chars[pos] = chars[pos] === "x" ? letter : letter.toUpperCase();
  };
  special(0o4000, 2, "s");
  special(0o2000, 5, "s");
  special(0o1000, 8, "t");
  return chars.join("");
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const s = Math.ceil(seconds);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

const TEXT_EXTENSIONS = new Set(
  (
    "txt md markdown rst log json jsonc json5 yaml yml toml ini cfg conf cnf config properties env " +
    "js jsx mjs cjs ts tsx css scss less html htm xml svg xsl vue svelte " +
    "py rb php pl lua go rs java kt c h cc cpp hpp cs swift sql " +
    "sh bash zsh fish ksh ps1 bat cmd service socket timer mount target rules " +
    "csv tsv list lst pem crt csr pub key asc tpl j2 tmpl tf tfvars hcl gradle diff patch lock"
  ).split(" "),
);

const TEXT_NAMES = new Set(
  (
    "dockerfile containerfile makefile gnumakefile rakefile gemfile procfile vagrantfile jenkinsfile " +
    "caddyfile readme license licence copying changelog authors notice todo version " +
    "hosts hostname fstab passwd group crontab profile environment motd issue resolv.conf " +
    "authorized_keys known_hosts config sshd_config ssh_config sudoers exports aliases"
  ).split(" "),
);

/** Tamaño máximo que acepta `sftp_read_text`. */
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/**
 * ¿Abrir con el editor al hacer doble clic? Extensiones y nombres conocidos de
 * texto, y archivos de puntos (`.bashrc`, `.env.local`). El resto se descarga.
 * El tamaño no cuenta aquí: un `.log` enorme se intenta abrir y el editor
 * explica por qué no puede, ofreciendo descargarlo.
 */
export function isTextLike(entry: Pick<FileEntry, "name" | "kind">): boolean {
  if (entry.kind === "dir") return false;
  const name = entry.name.toLowerCase();
  if (TEXT_NAMES.has(name)) return true;
  const dot = name.lastIndexOf(".");
  if (dot === 0) return true; // archivo de puntos sin extensión
  if (dot < 0) return false;
  if (TEXT_EXTENSIONS.has(name.slice(dot + 1))) return true;
  // `.env.local`, `.bashrc.bak`…: archivo de puntos con algo detrás
  if (name.startsWith(".")) return true;
  // `nginx.conf.bak`, `app.log.1`: mirar también la extensión anterior
  const prev = name.slice(0, dot);
  const prevDot = prev.lastIndexOf(".");
  return prevDot > 0 && /^(bak|old|orig|save|dist|example|sample|default|\d+)$/.test(name.slice(dot + 1))
    ? TEXT_EXTENSIONS.has(prev.slice(prevDot + 1))
    : false;
}
