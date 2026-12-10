// Servidor SFTP simulado: un árbol de archivos en memoria por sesión y una cola
// de transferencias que avanza con el tiempo (2 a la vez, como el núcleo real).
//
// Casos preparados para probar la interfaz:
//   /root                      → «Permiso denegado» al listar
//   /etc                       → solo lectura: guardar, crear, renombrar o borrar falla
//   ~/logs/access.log          → pasa de 2 MiB: `sftp_read_text` falla
//   ~/logo.png, ~/sshpro-agent → binarios: `sftp_read_text` falla
//   ~/copias/*.tar.gz          → 1,2 GB: descarga larga, para probar cancelar y la cola
//   subir algo cuyo nombre contenga «error» o «fallo» → la transferencia falla a medias
//
// Las rutas locales que existen en el disco simulado (mockLocal.ts) suben con su tamaño y su
// contenido; `sftp_download_to` deja lo descargado en ese disco.
import { t } from "../i18n";
import { mockLocal, type LocalNode } from "./mockLocal";
import { sleep, uuid } from "./mockUtil";
import type { FileEntry, FileKind, Id, SessionEvent, SftpListing, SftpText, Transfer } from "./types";

type Node = {
  name: string;
  kind: FileKind;
  size: number;
  modified: number;
  permissions: number;
  /** Solo carpetas. */
  children?: Map<string, Node>;
  /** Solo archivos de texto. */
  content?: string;
  /** Archivo que no es texto UTF-8. */
  binary?: boolean;
  /** Carpeta que no se puede listar. */
  denied?: boolean;
  /** Carpeta (y todo lo que cuelga) donde no se puede escribir. */
  readonly?: boolean;
  /** Destino de un enlace simbólico. */
  target?: string;
};

export type MockSftp = {
  home: string;
  list(path: string): Promise<SftpListing>;
  mkdir(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(path: string): Promise<void>;
  upload(localPaths: string[], remoteDir: string): Promise<Id[]>;
  pickUpload(remoteDir: string): Promise<Id[]>;
  download(remotePaths: string[]): Promise<Id[]>;
  downloadTo(remotePaths: string[], localDir: string): Promise<Id[]>;
  cancel(transferId: Id): Promise<void>;
  readText(path: string): Promise<SftpText>;
  writeText(path: string, content: string): Promise<void>;
  /** Cierre de la sesión: cancela lo que esté en curso. */
  dispose(): void;
};

const MAX_TEXT = 2 * 1024 * 1024;
const MAX_RUNNING = 2;
const TICK_MS = 150;
const MB = 1024 * 1024;
const now = () => Math.floor(Date.now() / 1000);
const daysAgo = (d: number) => now() - Math.round(d * 86400);
const byteLength = (text: string) => new TextEncoder().encode(text).length;

function dir(name: string, children: Node[], extra: Partial<Node> = {}): Node {
  return {
    name,
    kind: "dir",
    size: 4096,
    modified: daysAgo(3 + (name.length % 40)),
    permissions: 0o755,
    children: new Map(children.map((c) => [c.name, c])),
    ...extra,
  };
}

function text(name: string, content: string, extra: Partial<Node> = {}): Node {
  return {
    name,
    kind: "file",
    size: byteLength(content),
    modified: daysAgo(1 + (name.length % 25)),
    permissions: 0o644,
    content,
    ...extra,
  };
}

function blob(name: string, size: number, extra: Partial<Node> = {}): Node {
  return {
    name,
    kind: "file",
    size,
    modified: daysAgo(2 + (name.length % 60)),
    permissions: 0o644,
    binary: true,
    ...extra,
  };
}

const NGINX_CONF = `user www-data;
worker_processes auto;

events {
    worker_connections 1024;
}

http {
    include       mime.types;
    sendfile      on;
    gzip          on;

    upstream app {
        server 127.0.0.1:8000;
    }

    server {
        listen 80;
        server_name web-01.ejemplo.net;

        location / {
            proxy_pass http://app;
            proxy_set_header Host $host;
        }

        location /static/ {
            root /var/www/html;
            expires 7d;
        }
    }
}
`;

function buildTree(user: string): Node {
  const app = dir("app", [
    text(
      "Dockerfile",
      `FROM python:3.12-slim\nWORKDIR /app\nCOPY requirements.txt .\nRUN pip install --no-cache-dir -r requirements.txt\nCOPY . .\nEXPOSE 8000\nCMD ["python", "main.py"]\n`,
    ),
    text(
      "docker-compose.yml",
      `services:\n  app:\n    build: .\n    ports:\n      - "8000:8000"\n    env_file: .env\n    depends_on:\n      - db\n  db:\n    image: postgres:16\n    volumes:\n      - datos:/var/lib/postgresql/data\n\nvolumes:\n  datos: {}\n`,
    ),
    text(".env", `# Variables de la aplicación\nPUERTO=8000\nBASE_DE_DATOS=postgres://app@db/app\nDEPURACION=false\n`, {
      permissions: 0o600,
    }),
    text(
      "main.py",
      `"""Servidor de ejemplo."""\nfrom http.server import BaseHTTPRequestHandler, HTTPServer\nimport os\n\nPUERTO = int(os.environ.get("PUERTO", "8000"))\n\n\nclass Manejador(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(200)\n        self.end_headers()\n        self.wfile.write(b"hola\\n")\n\n\nif __name__ == "__main__":\n    HTTPServer(("", PUERTO), Manejador).serve_forever()\n`,
    ),
    text(
      "index.ts",
      `type Ajustes = { puerto: number; depuracion: boolean };\n\nexport function cargar(env: Record<string, string | undefined>): Ajustes {\n  return {\n    puerto: Number(env.PUERTO ?? 8000),\n    depuracion: env.DEPURACION === "true",\n  };\n}\n\nconsole.log(cargar(process.env));\n`,
    ),
    text(
      "config.json",
      `{\n  "nombre": "app",\n  "puerto": 8000,\n  "replicas": 2,\n  "funciones": ["cola", "informes"],\n  "limites": { "memoria": "512m", "cpu": 0.5 }\n}\n`,
    ),
    text(
      "schema.sql",
      `CREATE TABLE usuarios (\n  id      BIGSERIAL PRIMARY KEY,\n  correo  TEXT NOT NULL UNIQUE,\n  creado  TIMESTAMPTZ NOT NULL DEFAULT now()\n);\n\nSELECT correo, creado FROM usuarios WHERE creado > now() - interval '7 days';\n`,
    ),
    text(
      "deploy.sh",
      `#!/usr/bin/env bash\nset -euo pipefail\n\ncd "$(dirname "$0")"\ngit pull --ff-only\ndocker compose up -d --build\necho "Desplegado: $(date)"\n`,
      { permissions: 0o755 },
    ),
    text(
      "README.md",
      `# app\n\nServicio de ejemplo del servidor simulado.\n\n## Despliegue\n\n1. Edita \`.env\`.\n2. Ejecuta \`./deploy.sh\`.\n\n> Los cambios que guardes aquí solo viven en memoria.\n`,
    ),
    text(
      "index.html",
      `<!doctype html>\n<html lang="es">\n  <head>\n    <meta charset="utf-8" />\n    <title>app</title>\n  </head>\n  <body>\n    <h1>Funciona</h1>\n  </body>\n</html>\n`,
    ),
    text("ajustes.ini", `[servidor]\npuerto = 8000\nhilos = 4\n\n[registro]\nnivel = info\n`),
  ]);

  const longLines = Array.from(
    { length: 400 },
    (_, i) =>
      `2026-12-0${1 + (i % 3)}T10:${String(i % 60).padStart(2, "0")}:00Z [error] upstream timed out (110: Connection timed out) while reading response header from upstream, client: 10.8.0.${i % 250}, request: "GET /api/informes/${i} HTTP/1.1"`,
  ).join("\n");

  const home = dir(user, [
    text(".bashrc", `# ~/.bashrc\nexport EDITOR=vim\nalias ll='ls -alF'\nPS1='\\u@\\h:\\w\\$ '\n`),
    text(".profile", `# ~/.profile\nif [ -n "$BASH_VERSION" ] && [ -f "$HOME/.bashrc" ]; then\n  . "$HOME/.bashrc"\nfi\n`),
    dir(
      ".ssh",
      [text("authorized_keys", `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEjemploEjemploEjemploEjemploEjemploEjemplo deploy@portatil\n`, { permissions: 0o600 })],
      { permissions: 0o700 },
    ),
    dir("proyectos", [app]),
    dir("logs", [
      blob("access.log", 48 * MB + 12345, { binary: false }),
      text("error.log", longLines + "\n"),
    ]),
    dir("copias", [
      blob("backup-2026-11-30.tar.gz", 1200 * MB),
      blob("backup-2026-11-23.tar.gz", 1150 * MB),
      blob("dump-pequeño.sql.gz", 7 * MB),
    ]),
    dir("vacía", []),
    text("notas.txt", `Pendiente:\n- rotar los logs de nginx\n- revisar el espacio de /var\n- actualizar el certificado en enero\n`),
    blob("logo.png", 184_320),
    blob("sshpro-agent", 6 * MB + 4096, { permissions: 0o755 }),
    { name: "www", kind: "symlink", size: 13, modified: daysAgo(90), permissions: 0o777, target: "/var/www/html" },
  ]);

  return dir("", [
    dir(
      "etc",
      [
        dir("nginx", [text("nginx.conf", NGINX_CONF), text("mime.types", `types {\n    text/html  html htm;\n    text/css   css;\n}\n`)]),
        dir("ssh", [text("sshd_config", `Port 22\nPermitRootLogin no\nPasswordAuthentication yes\nSubsystem sftp /usr/lib/openssh/sftp-server\n`)]),
        text("hosts", `127.0.0.1 localhost\n10.8.0.21 web-01\n10.8.0.40 pg-primario\n`),
        text("environment", `LANG=es_ES.UTF-8\nPATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin\n`),
      ],
      { readonly: true },
    ),
    dir("home", [home]),
    dir("root", [], { denied: true, permissions: 0o700 }),
    dir("tmp", [], { permissions: 0o1777 }),
    dir("var", [
      dir("log", [text("syslog", `Dec  3 10:00:01 web-01 CRON[812]: (root) CMD (run-parts /etc/cron.hourly)\n`)]),
      dir("www", [dir("html", [text("index.html", `<!doctype html>\n<title>web-01</title>\n<h1>It works</h1>\n`)])]),
    ]),
  ]);
}

/** Copia de un nodo del disco local simulado, tal como queda en el servidor al subirlo. */
function fromLocal(local: LocalNode): Node {
  return local.kind === "dir"
    ? dir(local.name, [...(local.children?.values() ?? [])].map(fromLocal), { modified: now() })
    : { name: local.name, kind: "file", size: local.size, modified: now(), permissions: 0o644, binary: true };
}

function hash(text: string): number {
  let h = 2166136261;
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

type Job = {
  transfer: Transfer;
  /** Bytes por tick. */
  rate: number;
  /** Fracción (0..1) en la que falla, o null. */
  failAt: number | null;
  /** Al terminar bien (subidas: crea el archivo en el árbol). */
  onDone?: () => void;
};

export function createMockSftp(user: string, emit: (e: SessionEvent) => void): MockSftp {
  const root = buildTree(user === "root" ? "admin" : user);
  const home = `/home/${user === "root" ? "admin" : user}`;
  const jobs: Job[] = [];
  let timer: number | undefined;
  let disposed = false;

  /** Ruta canónica: absoluta, sin `.`, `..` ni barras repetidas. */
  function canonical(path: string): string {
    let p = path.trim();
    if (p === "~" || p.startsWith("~/")) p = home + p.slice(1);
    if (!p.startsWith("/")) p = `${home}/${p}`;
    const parts: string[] = [];
    for (const part of p.split("/")) {
      if (part === "" || part === ".") continue;
      if (part === "..") parts.pop();
      else parts.push(part);
    }
    return "/" + parts.join("/");
  }

  const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
  const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
  const join = (dirPath: string, name: string) => (dirPath === "/" ? `/${name}` : `${dirPath}/${name}`);

  /** Nodo de una ruta canónica, siguiendo enlaces. `readonly` se hereda de los padres. */
  function lookup(path: string, depth = 0): { node: Node; readonly: boolean; real: string } | null {
    let node = root;
    let readonly = Boolean(root.readonly);
    let real = "/";
    for (const part of path.split("/").filter(Boolean)) {
      const next = node.children?.get(part);
      if (!next) return null;
      real = join(real, part);
      node = next;
      if (node.kind === "symlink" && node.target && depth < 8) {
        const resolved = lookup(node.target, depth + 1);
        if (!resolved) return null;
        node = resolved.node;
        real = resolved.real;
        readonly = readonly || resolved.readonly;
      }
      readonly = readonly || Boolean(node.readonly);
    }
    return { node, readonly, real };
  }

  /** Nodo tal cual (sin seguir el último enlace) junto a su carpeta. */
  function locate(path: string): { parent: Node; node: Node | undefined; readonly: boolean; name: string } {
    const dirPath = parentOf(path);
    const found = lookup(dirPath);
    if (!found || found.node.kind !== "dir") throw t("mock.noSuchFolder", { path: dirPath });
    if (found.node.denied) throw t("mock.permissionDenied", { path: dirPath });
    const name = baseName(path);
    return { parent: found.node, node: found.node.children?.get(name), readonly: found.readonly, name };
  }

  function entry(dirPath: string, n: Node): FileEntry {
    return {
      name: n.name,
      path: join(dirPath, n.name),
      kind: n.kind,
      size: n.kind === "dir" ? 4096 : n.size,
      modified: n.modified,
      permissions: n.permissions,
    };
  }

  function totalSize(n: Node): number {
    if (n.kind !== "dir") return n.size;
    let sum = 0;
    for (const c of n.children?.values() ?? []) sum += totalSize(c);
    return sum;
  }

  // ── Transferencias ────────────────────────────────────

  const push = (t: Transfer) => {
    if (!disposed) emit({ type: "transfer", transfer: { ...t } });
  };

  function finish(job: Job, state: Transfer["state"], error: string | null = null) {
    job.transfer.state = state;
    job.transfer.error = error;
    jobs.splice(jobs.indexOf(job), 1);
    if (state === "done") job.onDone?.();
    push(job.transfer);
  }

  function tick() {
    const running = jobs.filter((j) => j.transfer.state === "running");
    for (const job of jobs) {
      if (running.length >= MAX_RUNNING) break;
      if (job.transfer.state !== "queued") continue;
      job.transfer.state = "running";
      running.push(job);
      push(job.transfer);
    }
    for (const job of running) {
      const tr = job.transfer;
      // Velocidad irregular, como una red de verdad.
      tr.transferred = Math.min(tr.total, tr.transferred + Math.round(job.rate * (0.6 + Math.random() * 0.8)));
      if (job.failAt !== null && tr.transferred >= tr.total * job.failAt) {
        finish(job, "error", t("mock.permissionDenied", { path: tr.remote_path }));
      } else if (tr.transferred >= tr.total) {
        finish(job, "done");
      } else {
        push(tr);
      }
    }
    if (jobs.length === 0) {
      window.clearInterval(timer);
      timer = undefined;
    }
  }

  function enqueue(job: Job): Id {
    jobs.push(job);
    push(job.transfer);
    timer ??= window.setInterval(tick, TICK_MS);
    return job.transfer.id;
  }

  /** Entre 5 y 11 MB/s según el nombre. */
  const rateFor = (name: string) => Math.round(((5 + (hash(name) % 7)) * MB * TICK_MS) / 1000);

  function startUpload(localPath: string, remoteDir: string): Id {
    const name = localPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "archivo";
    // Si la ruta está en el disco local simulado se sube tal cual; si no, se inventa.
    const local = mockLocal.stat(localPath);
    const isDir = local ? local.node.kind === "dir" : !/\.[^./\\]+$/.test(name); // sin extensión: carpeta
    const total = local
      ? Math.max(1, local.total)
      : isDir
        ? (20 + (hash(name) % 60)) * MB
        : Math.max(2048, (hash(name) % (36 * MB)) + 300_000);
    const remotePath = join(remoteDir, name);
    const failing = /error|fallo/i.test(name);
    return enqueue({
      transfer: {
        id: uuid(),
        direction: "upload",
        name,
        local_path: localPath,
        remote_path: remotePath,
        state: "queued",
        transferred: 0,
        total,
        error: null,
      },
      rate: rateFor(name),
      failAt: failing ? 0.45 : null,
      onDone: () => {
        const target = lookup(remoteDir);
        if (!target || target.node.kind !== "dir") return;
        const node: Node = local
          ? { ...fromLocal(local.node), name }
          : isDir
            ? dir(name, [blob("contenido.bin", total)], { modified: now() })
          : { name, kind: "file", size: total, modified: now(), permissions: 0o644, binary: true };
        target.node.children?.set(name, node); // las subidas sobrescriben
      },
    });
  }

  /** Descargas a una carpeta del disco local simulado: nunca pisan (añaden « (1)»). */
  function startDownloads(remotePaths: string[], localDir: string): Id[] {
    // Primero se valida todo: o empiezan todas las transferencias o ninguna.
    const sources = remotePaths.map((remote) => {
      const p = canonical(remote);
      const found = lookup(p);
      if (!found) throw t("mock.noSuchPath", { path: p });
      if (found.node.denied) throw t("mock.permissionDenied", { path: p });
      return { p, node: found.node };
    });
    mockLocal.reserve(localDir, "x"); // la carpeta de destino existe y se puede escribir
    return sources.map(({ p, node }) => {
      const name = baseName(p);
      const total = Math.max(1, totalSize(node));
      const localPath = mockLocal.reserve(localDir, name);
      const kind = node.kind === "dir" ? "dir" : "file";
      // El nombre queda ocupado desde ya: dos descargas iguales seguidas no chocan.
      mockLocal.put(localPath, kind, 0);
      return enqueue({
        transfer: {
          id: uuid(),
          direction: "download",
          name,
          local_path: localPath,
          remote_path: p,
          state: "queued",
          transferred: 0,
          total,
          error: null,
        },
        rate: rateFor(name),
        failAt: null,
        onDone: () => mockLocal.put(localPath, kind, total),
      });
    });
  }

  function writableDir(remoteDir: string): string {
    const path = canonical(remoteDir);
    const found = lookup(path);
    if (!found || found.node.kind !== "dir") throw t("mock.noSuchFolder", { path });
    if (found.node.denied || found.readonly) throw t("mock.permissionDenied", { path });
    return found.real;
  }

  return {
    home,

    async list(path) {
      await sleep(140 + Math.random() * 160);
      const p = canonical(path);
      const found = lookup(p);
      if (!found) throw t("mock.noSuchPath", { path: p });
      if (found.node.kind !== "dir") throw t("mock.notAFolder", { path: p });
      if (found.node.denied) throw t("mock.permissionDenied", { path: p });
      const entries = [...(found.node.children?.values() ?? [])]
        .map((n) => entry(found.real, n))
        .sort(
          (a, b) =>
            Number(b.kind === "dir") - Number(a.kind === "dir") || a.name.localeCompare(b.name, "es"),
        );
      return { path: found.real, entries };
    },

    async mkdir(path) {
      await sleep(120);
      const p = canonical(path);
      const { parent, node, readonly, name } = locate(p);
      if (!name || name.includes("/")) throw t("mock.folderNameInvalid");
      if (readonly) throw t("mock.permissionDenied", { path: p });
      if (node) throw t("mock.alreadyExists", { path: p });
      parent.children?.set(name, dir(name, [], { modified: now() }));
    },

    async rename(from, to) {
      await sleep(120);
      const src = canonical(from);
      const dst = canonical(to);
      const a = locate(src);
      if (!a.node) throw t("mock.noSuchPath", { path: src });
      const b = locate(dst);
      if (a.readonly || b.readonly) throw t("mock.permissionDenied", { path: a.readonly ? src : dst });
      if (b.node) throw t("mock.alreadyExists", { path: dst });
      if (dst === src || dst.startsWith(src + "/")) throw t("mock.moveIntoItself");
      a.parent.children?.delete(a.name);
      a.node.name = b.name;
      b.parent.children?.set(b.name, a.node);
    },

    async remove(path) {
      await sleep(160);
      const p = canonical(path);
      if (p === "/") throw t("mock.permissionDenied", { path: "/" });
      const { parent, node, readonly, name } = locate(p);
      if (!node) throw t("mock.noSuchPath", { path: p });
      if (readonly || node.denied) throw t("mock.permissionDenied", { path: p });
      parent.children?.delete(name);
    },

    async upload(localPaths, remoteDir) {
      const target = writableDir(remoteDir);
      return localPaths.map((local) => startUpload(local, target));
    },

    async pickUpload(remoteDir) {
      // Simulación: no hay selector de archivos; tras una pausa se «eligen» tres.
      const target = writableDir(remoteDir);
      await sleep(400);
      const n = 1 + (hash(String(Date.now())) % 90);
      return [`informe-${n}.pdf`, `captura-${n}.png`, `datos-${n}.csv`].map((name) =>
        startUpload(`/Users/simulado/Documentos/${name}`, target),
      );
    },

    async download(remotePaths) {
      await sleep(250); // el selector de carpeta de destino
      return startDownloads(remotePaths, mockLocal.downloads());
    },

    async downloadTo(remotePaths, localDir) {
      return startDownloads(remotePaths, localDir);
    },

    async cancel(transferId) {
      const job = jobs.find((j) => j.transfer.id === transferId);
      if (job) finish(job, "cancelled");
    },

    async readText(path) {
      await sleep(180 + Math.random() * 150);
      const p = canonical(path);
      const found = lookup(p);
      if (!found) throw t("mock.noSuchPath", { path: p });
      const n = found.node;
      if (n.kind === "dir") throw t("mock.isAFolder", { path: p });
      if (n.size > MAX_TEXT) throw t("mock.fileTooLarge", { size: (n.size / MB).toFixed(1) });
      if (n.binary || n.content === undefined) throw t("mock.notUtf8");
      return { content: n.content, size: n.size, modified: n.modified };
    },

    async writeText(path, content) {
      await sleep(250 + Math.random() * 200);
      const p = canonical(path);
      const { parent, node, readonly, name } = locate(p);
      if (readonly) throw t("mock.permissionDenied", { path: p });
      if (node && node.kind === "dir") throw t("mock.isAFolder", { path: p });
      // Si es un enlace, se escribe en su destino.
      const target = node?.kind === "symlink" ? lookup(p)?.node : node;
      if (target) {
        target.content = content;
        target.binary = false;
        target.size = byteLength(content);
        target.modified = now();
      } else {
        parent.children?.set(name, text(name, content, { modified: now() }));
      }
    },

    dispose() {
      for (const job of [...jobs]) finish(job, "cancelled");
      disposed = true;
      window.clearInterval(timer);
      timer = undefined;
    },
  };
}
