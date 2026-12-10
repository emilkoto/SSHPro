// Disco local simulado para el panel «Este equipo» de la vista dividida de SFTP.
// Es uno solo para toda la app (como el disco de verdad): lo que se descarga con
// `sftp_download_to` aparece aquí, y lo que se sube desde aquí llega al servidor
// simulado con su tamaño y su contenido.
//
// Casos preparados:
//   ~/privado                         → «Permiso denegado» al listar
//   ~/con-error.zip                   → subirlo falla a medias (como en mockSftp)
//   __sshproMock.localWindows(true)   → unidades C:\ y D:\ y rutas con «\» (por defecto, «/»)
import { t } from "../i18n";
import { sleep } from "./mockUtil";
import type { FileEntry, LocalListing } from "./types";

export type LocalNode = {
  name: string;
  kind: "file" | "dir";
  size: number;
  modified: number;
  children?: Map<string, LocalNode>;
  denied?: boolean;
};

const MB = 1024 * 1024;
const now = () => Math.floor(Date.now() / 1000);
const daysAgo = (d: number) => now() - Math.round(d * 86400);

function dir(name: string, children: LocalNode[], extra: Partial<LocalNode> = {}): LocalNode {
  return {
    name,
    kind: "dir",
    size: 0,
    modified: daysAgo(2 + (name.length % 30)),
    children: new Map(children.map((c) => [c.name, c])),
    ...extra,
  };
}

function file(name: string, size: number): LocalNode {
  return { name, kind: "file", size, modified: daysAgo(1 + (name.length % 45)) };
}

function userFolder(): LocalNode {
  return dir("simulado", [
    file(".zshrc", 412),
    dir("Descargas", [file("manual.pdf", 2 * MB + 5120), file("instalador.dmg", 84 * MB)]),
    dir("Documentos", [
      file("presupuesto-2027.xlsx", 48_200),
      file("contrato.docx", 96_300),
      file("notas.md", 1830),
      dir("facturas", [file("factura-001.pdf", 120_400), file("factura-002.pdf", 118_900)]),
    ]),
    dir("Proyectos", [
      dir("web", [
        file("index.html", 2210),
        file("estilos.css", 5400),
        file("app.js", 18_700),
        dir("img", [file("portada.jpg", 640_000), file("logo.svg", 3100)]),
      ]),
      dir("scripts", [file("copia.sh", 780), file("desplegar.sh", 1290)]),
    ]),
    dir("fotos", [file("playa.jpg", 3 * MB), file("montaña.jpg", 4 * MB + 2048), file("familia.png", 6 * MB)]),
    dir("privado", [], { denied: true }),
    dir("vacía", []),
    file("informe-anual.pdf", 5 * MB + 9000),
    file("con-error.zip", 22 * MB),
    file("tarea.txt", 640),
  ]);
}

type Root = { path: string; node: LocalNode };
type Disk = { sep: string; roots: Root[]; home: string };

function posixDisk(): Disk {
  return {
    sep: "/",
    home: "/Users/simulado",
    roots: [
      {
        path: "/",
        node: dir("", [
          dir("Applications", [dir("SSHPro.app", [file("Info.plist", 1200)])]),
          dir("Users", [userFolder(), dir("Shared", [])]),
          dir("tmp", [file("volcado.log", 14_000)]),
        ]),
      },
    ],
  };
}

function windowsDisk(): Disk {
  return {
    sep: "\\",
    home: "C:\\Users\\simulado",
    roots: [
      {
        path: "C:\\",
        node: dir("", [
          dir("Program Files", [dir("SSHPro", [file("SSHPro.exe", 18 * MB)])]),
          dir("Users", [userFolder(), dir("Public", [])]),
          dir("Windows", [], { denied: true }),
        ]),
      },
      {
        path: "D:\\",
        node: dir("", [dir("Copias", [file("servidor-2026-11.zip", 310 * MB)]), file("leeme.txt", 220)]),
      },
    ],
  };
}

let disk: Disk = posixDisk();

/** Raíz y partes de una ruta, resolviendo `.` y `..`; null si no pertenece a ninguna raíz. */
function parse(path: string): { root: Root; parts: string[] } | null {
  const windows = disk.sep === "\\";
  const text = windows ? path.trim().replace(/\//g, "\\") : path.trim();
  const root = disk.roots.find((r) =>
    windows
      ? text.toLowerCase().startsWith(r.path.toLowerCase()) ||
        text.toLowerCase() === r.path.slice(0, -1).toLowerCase()
      : text.startsWith(r.path),
  );
  if (!root) return null;
  const parts: string[] = [];
  for (const part of text.slice(root.path.length).split(disk.sep)) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return { root, parts };
}

const format = (root: Root, parts: string[]) => root.path + parts.join(disk.sep);

function find(path: string): { node: LocalNode; path: string; parent: string | null } | null {
  const parsed = parse(path);
  if (!parsed) return null;
  let node = parsed.root.node;
  for (const part of parsed.parts) {
    const next = node.children?.get(part);
    if (!next) return null;
    node = next;
  }
  return {
    node,
    path: format(parsed.root, parsed.parts),
    parent: parsed.parts.length > 0 ? format(parsed.root, parsed.parts.slice(0, -1)) : null,
  };
}

const join = (dirPath: string, name: string) =>
  dirPath.endsWith(disk.sep) ? dirPath + name : dirPath + disk.sep + name;

function totalSize(node: LocalNode): number {
  if (node.kind !== "dir") return node.size;
  let sum = 0;
  for (const child of node.children?.values() ?? []) sum += totalSize(child);
  return sum;
}

/** `nombre (1).ext`, `nombre (2).ext`…: las descargas nunca pisan un archivo local. */
function freeName(folder: LocalNode, name: string): string {
  if (!folder.children?.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 1; ; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!folder.children.has(candidate)) return candidate;
  }
}

export const mockLocal = {
  home: () => disk.home,
  roots: () => disk.roots.map((r) => r.path),
  /** Destino de las descargas con selector nativo (`sftp_download`). */
  downloads: () => join(disk.home, "Descargas"),

  async list(path: string): Promise<LocalListing> {
    await sleep(60 + Math.random() * 80);
    const found = find(path);
    if (!found) throw t("mock.noSuchPath", { path });
    if (found.node.kind !== "dir") throw t("mock.notAFolder", { path: found.path });
    if (found.node.denied) throw t("mock.permissionDenied", { path: found.path });
    const windows = disk.sep === "\\";
    const entries: FileEntry[] = [...(found.node.children?.values() ?? [])]
      .map((n) => ({
        name: n.name,
        path: join(found.path, n.name),
        kind: n.kind,
        size: n.kind === "dir" ? 0 : n.size,
        modified: n.modified,
        permissions: windows ? null : n.kind === "dir" ? 0o755 : 0o644,
      }))
      .sort(
        (a, b) => Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name, "es"),
      );
    return { path: found.path, parent: found.parent, entries };
  },

  /** Para las subidas: el nodo de una ruta local (null si no está en el disco simulado). */
  stat(path: string): { node: LocalNode; total: number } | null {
    const found = find(path);
    return found ? { node: found.node, total: totalSize(found.node) } : null;
  },

  /** Comprueba que `localDir` admite descargas y reserva el nombre de destino; devuelve su ruta. */
  reserve(localDir: string, name: string): string {
    const found = find(localDir);
    if (!found || found.node.kind !== "dir") throw t("mock.noSuchFolder", { path: localDir });
    if (found.node.denied) throw t("mock.permissionDenied", { path: found.path });
    return join(found.path, freeName(found.node, name));
  },

  /** Una descarga terminada deja su archivo o carpeta en el disco simulado. */
  put(localPath: string, kind: "file" | "dir", size: number) {
    const parsed = parse(localPath);
    if (!parsed || parsed.parts.length === 0) return;
    const name = parsed.parts[parsed.parts.length - 1];
    const folder = find(format(parsed.root, parsed.parts.slice(0, -1)))?.node;
    if (!folder?.children) return;
    folder.children.set(
      name,
      kind === "dir"
        ? dir(name, [file("contenido.bin", size)], { modified: now() })
        : { name, kind: "file", size, modified: now() },
    );
  },

  /** Cambia el disco simulado entre macOS/Linux y Windows (varias unidades, rutas con «\»). */
  setWindows(windows: boolean) {
    disk = windows ? windowsDisk() : posixDisk();
  },
};
