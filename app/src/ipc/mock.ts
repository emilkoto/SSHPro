// Núcleo simulado en memoria para desarrollar la interfaz en un navegador.
// Nunca guarda los secretos que recibe: solo anota que "hay uno guardado".
import type { Backend } from "./backend";
import { createMockAccount, newPersonalTeam } from "./mockAccount";
import { createMockSftp, type MockSftp } from "./mockSftp";
import { clone, fakeFingerprint, sleep, uuid } from "./mockUtil";
import type {
  Category,
  CategoryInput,
  Host,
  HostInput,
  Id,
  SessionEvent,
  SessionRequest,
  SshKey,
  Team,
} from "./types";

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

type Session = {
  id: Id;
  emit: (e: SessionEvent) => void;
  /** Quien escucha ahora; null mientras la sesión está soltada (`sessionDetach`). */
  sink: ((e: SessionEvent) => void) | null;
  /** Eventos que esperan a `sessionAttach`. */
  held: SessionEvent[];
  closed: boolean;
  hostKeyAnswer?: (accept: boolean) => void;
  secretAnswer?: (a: { secret: string | null; remember: boolean }) => void;
  line: string;
  shell: boolean;
  prompt: string;
  cols: number;
  rows: number;
  /** Solo en sesiones SFTP, desde `sftp_ready`. */
  sftp?: MockSftp;
};

export function createMockBackend(): Backend {
  const personal = newPersonalTeam();
  const teams: Team[] = [personal];
  const catProd = uuid();
  const catDb = uuid();
  const catLab = uuid();

  const categories: Category[] = [
    { id: catProd, team_id: personal.id, name: "Producción", parent_id: null },
    { id: catDb, team_id: personal.id, name: "Bases de datos", parent_id: catProd },
    { id: catLab, team_id: personal.id, name: "Laboratorio", parent_id: null },
  ];

  const keyDeploy = uuid();
  const keys: SshKey[] = [
    {
      id: keyDeploy,
      team_id: personal.id,
      name: "deploy_ed25519",
      key_type: "ssh-ed25519",
      fingerprint: fakeFingerprint("deploy_ed25519"),
      encrypted: false,
      passphrase_saved: false,
    },
    {
      id: uuid(),
      team_id: personal.id,
      name: "admin_rsa",
      key_type: null,
      fingerprint: null,
      encrypted: true,
      passphrase_saved: false,
    },
  ];
  let importCount = 0;

  const hosts: Host[] = [
    {
      id: uuid(),
      team_id: personal.id,
      name: "web-01",
      category_id: catProd,
      endpoints: [
        { id: uuid(), label: "VPN1", address: "10.8.0.21", port: 22 },
        { id: uuid(), label: "VPN2", address: "10.9.0.21", port: 22 },
        { id: uuid(), label: "Pública", address: "web-01.ejemplo.net", port: 2222 },
      ],
      username: "deploy",
      auth: { type: "password" },
      tags: ["nginx", "frontal"],
      notes: "Servidor web principal.",
      password_saved: false,
    },
    {
      id: uuid(),
      team_id: personal.id,
      name: "pg-primario",
      category_id: catDb,
      endpoints: [{ id: uuid(), label: "VPN1", address: "10.8.0.40", port: 22 }],
      username: "postgres",
      auth: { type: "key", key_id: keyDeploy },
      tags: ["postgres"],
      notes: "",
      password_saved: false,
    },
    {
      id: uuid(),
      team_id: personal.id,
      name: "backup-antiguo",
      category_id: catLab,
      endpoints: [{ id: uuid(), label: "LAN", address: "192.168.1.90", port: 22 }],
      username: "root",
      auth: { type: "password" },
      tags: ["huella-cambiada"],
      notes: "Simulación: la huella del servidor ha cambiado respecto a la conocida.",
      password_saved: false,
    },
    {
      id: uuid(),
      team_id: personal.id,
      name: "router-oficina",
      category_id: null,
      endpoints: [{ id: uuid(), label: "LAN", address: "inalcanzable.ejemplo", port: 22 }],
      username: "admin",
      auth: { type: "password" },
      tags: [],
      notes: "Simulación: ningún endpoint responde.",
      password_saved: false,
    },
  ];

  /** known_hosts simulado: "address:port" → huella */
  const knownHosts = new Map<string, string>();
  knownHosts.set("192.168.1.90:22", fakeFingerprint("clave-anterior"));

  const sessions = new Map<Id, Session>();
  /** Sesiones soltadas, también las que terminaron mientras tanto. */
  const detached = new Map<Id, Session>();
  const tabListeners = new Set<(tab: unknown) => void>();
  /** No hay más ventanas: la pestaña "movida" vuelve a esta, como si llegara de otra. */
  const deliverTab = (tab: unknown) => {
    const copy: unknown = JSON.parse(JSON.stringify(tab)); // viaja serializada, como en Tauri
    window.setTimeout(() => tabListeners.forEach((cb) => cb(copy)), 300);
  };
  const sim = createMockAccount({ teams, categories, hosts, keys });

  function validateHost(h: HostInput, teamId: Id) {
    if (!h.name.trim()) throw "El nombre no puede estar vacío";
    if (!h.username.trim()) throw "El usuario no puede estar vacío";
    if (h.endpoints.length === 0) throw "Hace falta al menos un endpoint";
    for (const e of h.endpoints) {
      if (!e.address.trim()) throw "La dirección del endpoint no puede estar vacía";
      if (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535) throw "Puerto no válido";
    }
    if (h.auth.type === "key_file" && !h.auth.path.trim()) throw "Falta la ruta de la clave";
    if (h.auth.type === "key") {
      const keyId = h.auth.key_id;
      const key = keys.find((k) => k.id === keyId);
      if (!key) throw "La clave seleccionada no existe";
      if (key.team_id !== teamId) throw "La clave debe ser del mismo team que el host";
    }
    if (h.category_id !== null) {
      const category = categories.find((c) => c.id === h.category_id);
      if (category && category.team_id !== teamId) {
        throw "La categoría debe ser del mismo team que el host";
      }
    }
  }

  /** Team de una edición o de un alta; comprueba que se puede escribir en él. */
  function writableTeam(existing: { team_id: Id } | null, requested: Id | undefined): Id {
    if (existing && requested && requested !== existing.team_id) {
      throw "Un elemento no puede cambiar de team";
    }
    const teamId = existing ? existing.team_id : sim.resolveTeam(requested);
    sim.assertWritable(teamId);
    return teamId;
  }

  function findHost(id: Id): Host {
    const h = hosts.find((x) => x.id === id);
    if (!h) throw "Host no encontrado";
    return h;
  }

  function findKey(id: Id): SshKey {
    const k = keys.find((x) => x.id === id);
    if (!k) throw "Clave no encontrada";
    return k;
  }

  function send(s: Session, text: string) {
    if (!s.closed) s.emit({ type: "data", data: toBase64(text) });
  }

  function close(s: Session, reason: string | null, exit_status: number | null) {
    if (s.closed) return;
    s.closed = true;
    sessions.delete(s.id);
    s.sftp?.dispose(); // cancela las transferencias en curso (emite antes del `closed`)
    s.emit({ type: "closed", reason, exit_status });
  }

  async function run(s: Session, req: SessionRequest) {
    const host = hosts.find((h) => h.id === req.host_id);
    if (!host) return close(s, "Host no encontrado", null);

    let endpoint = host.endpoints[0];
    if (req.endpoint_id === null) {
      s.emit({ type: "status", stage: "probing", endpoint_label: null });
      await sleep(600);
      const reachable = host.endpoints.find((e) => !e.address.startsWith("inalcanzable"));
      if (!reachable) return close(s, "Ningún endpoint responde (tiempo de espera agotado)", null);
      endpoint = reachable;
    } else {
      const chosen = host.endpoints.find((e) => e.id === req.endpoint_id);
      if (!chosen) return close(s, "Endpoint no encontrado", null);
      endpoint = chosen;
    }
    if (s.closed) return;

    s.emit({ type: "status", stage: "connecting", endpoint_label: endpoint.label });
    await sleep(500);
    if (s.closed) return;
    if (endpoint.address.startsWith("inalcanzable")) {
      return close(s, `No se pudo conectar con ${endpoint.address}:${endpoint.port}`, null);
    }

    const hostKeyId = `${endpoint.address}:${endpoint.port}`;
    const fingerprint = fakeFingerprint(hostKeyId);
    const known = knownHosts.get(hostKeyId);
    if (known !== fingerprint) {
      const accept = await new Promise<boolean>((resolve) => {
        s.hostKeyAnswer = resolve;
        s.emit({
          type: "host_key_prompt",
          host: endpoint.address,
          port: endpoint.port,
          key_type: "ssh-ed25519",
          fingerprint,
          previous_fingerprint: known ?? null,
        });
      });
      s.hostKeyAnswer = undefined;
      if (s.closed) return;
      if (!accept) return close(s, "Clave del servidor rechazada", null);
      knownHosts.set(hostKeyId, fingerprint);
    }

    s.emit({ type: "status", stage: "authenticating", endpoint_label: endpoint.label });
    await sleep(350);
    if (s.closed) return;

    // Con clave guardada la passphrase pertenece a la clave; si no, al host.
    const auth = host.auth;
    const savedKey = auth.type === "key" ? keys.find((k) => k.id === auth.key_id) : undefined;
    if (auth.type === "key" && !savedKey) return close(s, "La clave del host ya no existe", null);
    const needsSecret = savedKey
      ? savedKey.encrypted && !savedKey.passphrase_saved
      : !host.password_saved;
    if (needsSecret) {
      const kind = auth.type === "password" ? "password" : "passphrase";
      let retry = false;
      for (let attempt = 0; ; attempt++) {
        const answer = await new Promise<{ secret: string | null; remember: boolean }>(
          (resolve) => {
            s.secretAnswer = resolve;
            s.emit({ type: "secret_prompt", kind, retry });
          },
        );
        s.secretAnswer = undefined;
        if (s.closed) return;
        if (answer.secret === null) return close(s, "Autenticación cancelada", null);
        await sleep(300);
        if (s.closed) return;
        // Simulación: cualquier secreto vale salvo "mal" o vacío.
        if (answer.secret !== "" && answer.secret !== "mal") {
          if (answer.remember) {
            if (savedKey) savedKey.passphrase_saved = true;
            else host.password_saved = true;
          }
          break;
        }
        if (attempt >= 2) return close(s, "Autenticación fallida: demasiados intentos", null);
        retry = true;
      }
    }

    s.emit({ type: "status", stage: "connected", endpoint_label: endpoint.label });
    if (req.kind === "sftp") {
      s.sftp = createMockSftp(host.username, s.emit);
      await sleep(150);
      if (!s.closed) s.emit({ type: "sftp_ready", home: s.sftp.home });
      return;
    }
    s.shell = true;
    s.prompt = `\x1b[32m${host.username}@${host.name}\x1b[0m:\x1b[34m~\x1b[0m$ `;
    send(
      s,
      `Sesión simulada en ${host.name} (${endpoint.label || endpoint.address}).\r\n` +
        `Esto es un eco local: escribe algo y pulsa Intro. Órdenes: help, size, exit.\r\n\r\n` +
        s.prompt,
    );
  }

  /** Los comandos `sftp_*` devuelven promesas que rechazan con un texto legible. */
  function sftp(sessionId: Id): MockSftp {
    const s = sessions.get(sessionId);
    if (!s?.sftp) throw "La sesión SFTP no existe o ya terminó";
    return s.sftp;
  }

  function handleInput(s: Session, data: string) {
    if (!s.shell) return;
    for (const ch of data) {
      if (ch === "\r") {
        const line = s.line.trim();
        s.line = "";
        send(s, "\r\n");
        if (line === "exit") {
          send(s, "logout\r\n");
          return close(s, null, 0);
        } else if (line === "help") {
          send(s, "help  size  exit — cualquier otra cosa se repite como eco.\r\n");
        } else if (line === "size") {
          send(s, `${s.cols}x${s.rows}\r\n`);
        } else if (line) {
          send(s, `eco: ${line}\r\n`);
        }
        send(s, s.prompt);
      } else if (ch === "\x7f") {
        if (s.line.length > 0) {
          s.line = s.line.slice(0, -1);
          send(s, "\b \b");
        }
      } else if (ch === "\x03") {
        s.line = "";
        send(s, "^C\r\n" + s.prompt);
      } else if (ch === "\x04") {
        send(s, "logout\r\n");
        return close(s, null, 0);
      } else if (ch >= " ") {
        s.line += ch;
        send(s, ch);
      }
    }
  }

  return {
    isMock: true,
    ...sim.commands,

    async appInfo() {
      return { version: "0.1.0", core_version: "simulado" };
    },
    async vaultGet() {
      return clone({ teams, categories, hosts, keys });
    },
    async hostSave(input: HostInput) {
      const existing = input.id ? findHost(input.id) : null;
      const teamId = writableTeam(existing, input.team_id);
      validateHost(input, teamId);
      const endpoints = input.endpoints.map((e) => ({ ...e, id: e.id ?? uuid() }));
      const base = {
        name: input.name,
        category_id: input.category_id,
        username: input.username,
        auth: input.auth,
        tags: input.tags,
        notes: input.notes,
        endpoints,
      };
      sim.touch();
      if (existing) {
        Object.assign(existing, base);
        return clone(existing);
      }
      const created: Host = { id: uuid(), team_id: teamId, ...base, password_saved: false };
      hosts.push(created);
      return clone(created);
    },
    async hostDelete(id) {
      const i = hosts.findIndex((h) => h.id === id);
      if (i < 0) throw "Host no encontrado";
      sim.assertWritable(hosts[i].team_id);
      hosts.splice(i, 1);
      sim.touch();
    },
    async hostForgetPassword(id) {
      const h = findHost(id);
      h.password_saved = false;
      return clone(h);
    },
    async categorySave(input: CategoryInput) {
      if (!input.name.trim()) throw "El nombre no puede estar vacío";
      const c = input.id ? (categories.find((x) => x.id === input.id) ?? null) : null;
      if (input.id && !c) throw "Categoría no encontrada";
      const teamId = writableTeam(c, input.team_id);
      const parent = categories.find((x) => x.id === input.parent_id);
      if (parent && parent.team_id !== teamId) throw "La categoría superior es de otro team";
      sim.touch();
      if (c) {
        c.name = input.name;
        c.parent_id = input.parent_id;
        return clone(c);
      }
      const created: Category = {
        id: uuid(),
        team_id: teamId,
        name: input.name,
        parent_id: input.parent_id,
      };
      categories.push(created);
      return clone(created);
    },
    async categoryDelete(id) {
      const i = categories.findIndex((c) => c.id === id);
      if (i < 0) throw "Categoría no encontrada";
      sim.assertWritable(categories[i].team_id);
      sim.touch();
      const parent = categories[i].parent_id;
      categories.splice(i, 1);
      for (const c of categories) if (c.parent_id === id) c.parent_id = parent;
      for (const h of hosts) if (h.category_id === id) h.category_id = parent;
    },

    async keyImport(teamId) {
      // Simulación: no hay selector de archivos; se fabrica una clave tras una pausa.
      const team = sim.resolveTeam(teamId);
      sim.assertWritable(team);
      await sleep(500);
      const n = ++importCount;
      const encrypted = n % 2 === 0;
      const name = `id_ed25519_${n}`;
      const key: SshKey = {
        id: uuid(),
        team_id: team,
        name,
        key_type: encrypted ? null : "ssh-ed25519",
        fingerprint: encrypted ? null : fakeFingerprint(name),
        encrypted,
        passphrase_saved: false,
      };
      keys.push(key);
      sim.touch();
      return clone(key);
    },
    async keyRename(id, name) {
      if (!name.trim()) throw "El nombre no puede estar vacío";
      const k = findKey(id);
      sim.assertWritable(k.team_id);
      k.name = name.trim();
      sim.touch();
      return clone(k);
    },
    async keyForgetPassphrase(id) {
      const k = findKey(id);
      k.passphrase_saved = false;
      return clone(k);
    },
    async keyDelete(id) {
      sim.assertWritable(findKey(id).team_id);
      const users = hosts.filter((h) => h.auth.type === "key" && h.auth.key_id === id);
      if (users.length > 0) {
        throw `No se puede eliminar: la usan ${users.map((h) => h.name).join(", ")}`;
      }
      keys.splice(keys.findIndex((k) => k.id === id), 1);
      sim.touch();
    },

    async sessionOpen(request, onEvent) {
      const s: Session = {
        id: uuid(),
        emit: (e) => setTimeout(() => (s.sink ? s.sink(e) : s.held.push(e)), 0),
        sink: onEvent,
        held: [],
        closed: false,
        line: "",
        shell: false,
        prompt: "$ ",
        cols: request.cols,
        rows: request.rows,
      };
      sessions.set(s.id, s);
      void run(s, request);
      return s.id;
    },
    async sessionWrite(sessionId, data) {
      const s = sessions.get(sessionId);
      if (s) handleInput(s, data);
    },
    async sessionResize(sessionId, cols, rows) {
      const s = sessions.get(sessionId);
      if (s) {
        s.cols = cols;
        s.rows = rows;
      }
    },
    async sessionClose(sessionId) {
      const s = sessions.get(sessionId);
      if (!s) return;
      close(s, null, null);
      s.hostKeyAnswer?.(false);
      s.secretAnswer?.({ secret: null, remember: false });
    },
    async sessionAnswerHostKey(sessionId, accept) {
      sessions.get(sessionId)?.hostKeyAnswer?.(accept);
    },
    async sessionAnswerSecret(sessionId, secret, remember) {
      sessions.get(sessionId)?.secretAnswer?.({ secret, remember });
    },

    async sessionDetach(sessionId) {
      const s = sessions.get(sessionId);
      const sink = s?.sink;
      if (!s || !sink) return false;
      s.sink = null;
      detached.set(s.id, s);
      setTimeout(() => sink({ type: "detached" }), 0);
      return true;
    },
    async sessionAttach(sessionId, onEvent) {
      const s = detached.get(sessionId);
      if (!s) throw "La sesión terminó mientras se movía la pestaña.";
      detached.delete(sessionId);
      for (const e of s.held.splice(0)) setTimeout(() => onEvent(e), 0);
      s.sink = onEvent;
    },

    windowLabel: "main",
    windowList: async () => [{ label: "main", title: document.title, current: true }],
    async windowSetTitle(title) {
      document.title = title;
    },
    async windowOpen(tab) {
      if (tab !== null) deliverTab(tab);
    },
    windowTakeTab: async () => null,
    async windowSendTab(_label, tab) {
      deliverTab(tab);
    },
    async windowClose() {},
    async windowReady() {},
    tabDrag: async () => null,
    async onTabIncoming(cb) {
      const listener = (tab: unknown) => cb(tab); // propio de cada suscripción
      tabListeners.add(listener);
      return () => void tabListeners.delete(listener);
    },
    onTabDragTarget: async () => () => {},
    onMenuCommand: async () => () => {},

    sftpList: async (sessionId, path) => sftp(sessionId).list(path),
    sftpMkdir: async (sessionId, path) => sftp(sessionId).mkdir(path),
    sftpRename: async (sessionId, from, to) => sftp(sessionId).rename(from, to),
    sftpDelete: async (sessionId, path) => sftp(sessionId).remove(path),
    sftpUpload: async (sessionId, localPaths, remoteDir) => sftp(sessionId).upload(localPaths, remoteDir),
    sftpPickUpload: async (sessionId, remoteDir) => sftp(sessionId).pickUpload(remoteDir),
    sftpDownload: async (sessionId, remotePaths) => sftp(sessionId).download(remotePaths),
    sftpCancel: async (sessionId, transferId) => sftp(sessionId).cancel(transferId),
    sftpReadText: async (sessionId, path) => sftp(sessionId).readText(path),
    sftpWriteText: async (sessionId, path, content) => sftp(sessionId).writeText(path, content),
  };
}
