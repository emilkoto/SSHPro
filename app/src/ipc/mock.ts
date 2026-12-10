// Núcleo simulado en memoria para desarrollar la interfaz en un navegador.
// Nunca guarda los secretos que recibe: solo anota que "hay uno guardado".
import { t } from "../i18n";
import type { Backend } from "./backend";
import { createMockAccount, newPersonalTeam } from "./mockAccount";
import { mockLocal } from "./mockLocal";
import { createMockSftp, type MockSftp } from "./mockSftp";
import { clone, fakeFingerprint, fakePublicKey, sleep, uuid } from "./mockUtil";
import type {
  Category,
  CategoryInput,
  Host,
  HostInput,
  Id,
  ImportSummary,
  KeyAlgorithm,
  SessionEvent,
  SessionRequest,
  SshKey,
  Team,
  UpdateInfo,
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
      passphrase_shared: false,
      public_key: fakePublicKey("ssh-ed25519", "deploy_ed25519", "deploy_ed25519"),
    },
    {
      id: uuid(),
      team_id: personal.id,
      name: "admin_rsa",
      key_type: null,
      fingerprint: null,
      encrypted: true,
      passphrase_saved: false,
      passphrase_shared: false,
      public_key: null,
    },
  ];
  let importCount = 0;
  const nowSeconds = () => Math.floor(Date.now() / 1000);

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
      last_connected: nowSeconds() - 3600,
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
      last_connected: nowSeconds() - 3 * 86400,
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
      last_connected: null,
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
      last_connected: null,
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

  // ── Exportación e importación ──
  // Simulación: no hay diálogos nativos. `export_vault` «guarda» en memoria y devuelve una ruta
  // inventada; `import_pick` devuelve la última exportación o, si no hay, un archivo de ejemplo
  // cuya contraseña es "correcta-12345" (cualquier otra falla). Para simular que el usuario
  // cancela el siguiente diálogo nativo: __sshproMock.cancelNextPick() en la consola.
  type ExportFile = { password: string; categories: Category[]; hosts: Host[]; keys: SshKey[] };
  const SAMPLE_EXPORT = "/simulado/Descargas/ejemplo.sshpro";
  const files = new Map<string, ExportFile>();
  let lastExport: string | null = null;
  let cancelNext = false;
  const pickCancelled = () => {
    const cancelled = cancelNext;
    cancelNext = false;
    return cancelled;
  };
  {
    const cat = uuid();
    const key = uuid();
    const sample = (name: string, address: string, withKey: boolean): Host => ({
      id: uuid(),
      team_id: personal.id,
      name,
      category_id: cat,
      endpoints: [{ id: uuid(), label: "VPN1", address, port: 22 }],
      username: "ops",
      auth: withKey ? { type: "key", key_id: key } : { type: "password" },
      tags: ["importado"],
      notes: "",
      password_saved: false,
      last_connected: null,
    });
    files.set(SAMPLE_EXPORT, {
      password: "correcta-12345",
      categories: [{ id: cat, team_id: personal.id, name: "Importados", parent_id: null }],
      hosts: [sample("cache-01", "10.8.3.11", true), sample("cache-02", "10.8.3.12", false)],
      keys: [
        {
          id: key,
          team_id: personal.id,
          name: "ops_ed25519",
          key_type: "ssh-ed25519",
          fingerprint: fakeFingerprint("ops_ed25519"),
          encrypted: false,
          passphrase_saved: false,
          passphrase_shared: false,
          public_key: fakePublicKey("ssh-ed25519", "ops_ed25519", "ops_ed25519"),
        },
      ],
    });
  }
  // ── Actualizaciones ──
  // Como en `tauri dev`, `update_check` devuelve null. Desde la consola:
  //   __sshproMock.updateAvailable()                 las comprobaciones encuentran la 0.2.0, con notas
  //   __sshproMock.updateAvailable({ version: "0.3.0", notes: null, totalKnown: false })
  //   __sshproMock.updateAvailable(null)             vuelve a «al día»
  //   __sshproMock.failNextUpdateCheck("texto")      la siguiente comprobación falla
  //   __sshproMock.failNextUpdateInstall("texto")    la siguiente instalación falla a media descarga
  const updateSim: {
    available: UpdateInfo | null;
    totalKnown: boolean;
    checkError: string | null;
    installError: string | null;
  } = { available: null, totalKnown: true, checkError: null, installError: null };

  if (typeof window !== "undefined") {
    const hook = (window as unknown as { __sshproMock?: Record<string, unknown> }).__sshproMock;
    if (hook) {
      hook.cancelNextPick = () => void (cancelNext = true);
      hook.localWindows = (windows = true) => mockLocal.setWindows(Boolean(windows));
      hook.updateAvailable = (
        update: { version?: string; notes?: string | null; totalKnown?: boolean } | null = {},
      ) => {
        updateSim.totalKnown = update?.totalKnown ?? true;
        updateSim.available = update && {
          version: update.version ?? "0.2.0",
          current_version: "0.1.0",
          notes: update.notes === undefined ? t("mock.updateNotes") : update.notes,
          date: new Date().toISOString(),
        };
      };
      hook.failNextUpdateCheck = (message?: string) =>
        void (updateSim.checkError = message ?? t("mock.noServerResponds"));
      hook.failNextUpdateInstall = (message?: string) =>
        void (updateSim.installError = message ?? t("mock.updateSignature"));
    }
  }

  const KEY_TYPE: Record<KeyAlgorithm, string> = {
    ed25519: "ssh-ed25519",
    "ecdsa-p256": "ecdsa-sha2-nistp256",
    "ecdsa-p384": "ecdsa-sha2-nistp384",
    "ecdsa-p521": "ecdsa-sha2-nistp521",
    "rsa-3072": "ssh-rsa",
    "rsa-4096": "ssh-rsa",
  };

  /** Simulación: una pública cuyo comentario sea "otra" no corresponde a la privada. */
  function checkPublicKey(line: string) {
    const [type, body, comment] = line.split(/\s+/);
    if (!/^(ssh-(ed25519|rsa)|ecdsa-sha2-nistp(256|384|521))$/.test(type ?? "") || !body) {
      throw t("mock.publicKeyInvalid");
    }
    if (comment === "otra") throw t("mock.publicKeyMismatch");
  }

  function validateHost(h: HostInput, teamId: Id) {
    if (!h.name.trim()) throw t("mock.nameEmpty");
    if (!h.username.trim()) throw t("mock.usernameEmpty");
    if (h.endpoints.length === 0) throw t("mock.endpointRequired");
    for (const e of h.endpoints) {
      if (!e.address.trim()) throw t("mock.endpointAddressEmpty");
      if (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535) throw t("mock.portInvalid");
    }
    if (h.auth.type === "key_file" && !h.auth.path.trim()) throw t("mock.keyPathMissing");
    if (h.auth.type === "key") {
      const keyId = h.auth.key_id;
      const key = keys.find((k) => k.id === keyId);
      if (!key) throw t("mock.selectedKeyMissing");
      if (key.team_id !== teamId) throw t("mock.keyOtherTeam");
    }
    if (h.category_id !== null) {
      const category = categories.find((c) => c.id === h.category_id);
      if (category && category.team_id !== teamId) {
        throw t("mock.categoryOtherTeam");
      }
    }
  }

  /** Team de una edición o de un alta; comprueba que se puede escribir en él. */
  function writableTeam(existing: { team_id: Id } | null, requested: Id | undefined): Id {
    if (existing && requested && requested !== existing.team_id) {
      throw t("mock.teamChange");
    }
    const teamId = existing ? existing.team_id : sim.resolveTeam(requested);
    sim.assertWritable(teamId);
    return teamId;
  }

  function findHost(id: Id): Host {
    const h = hosts.find((x) => x.id === id);
    if (!h) throw t("mock.hostNotFound");
    return h;
  }

  function findKey(id: Id): SshKey {
    const k = keys.find((x) => x.id === id);
    if (!k) throw t("mock.keyNotFound");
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
    if (!host) return close(s, t("mock.hostNotFound"), null);

    let endpoint = host.endpoints[0];
    if (req.endpoint_id === null) {
      s.emit({ type: "status", stage: "probing", endpoint_label: null });
      await sleep(600);
      const reachable = host.endpoints.find((e) => !e.address.startsWith("inalcanzable"));
      if (!reachable) return close(s, t("mock.noEndpointResponds"), null);
      endpoint = reachable;
    } else {
      const chosen = host.endpoints.find((e) => e.id === req.endpoint_id);
      if (!chosen) return close(s, t("mock.endpointNotFound"), null);
      endpoint = chosen;
    }
    if (s.closed) return;

    s.emit({ type: "status", stage: "connecting", endpoint_label: endpoint.label });
    await sleep(500);
    if (s.closed) return;
    if (endpoint.address.startsWith("inalcanzable")) {
      return close(s, t("mock.connectFailed", { address: endpoint.address, port: endpoint.port }), null);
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
      if (!accept) return close(s, t("mock.hostKeyRejected"), null);
      knownHosts.set(hostKeyId, fingerprint);
    }

    s.emit({ type: "status", stage: "authenticating", endpoint_label: endpoint.label });
    await sleep(350);
    if (s.closed) return;

    // Con clave guardada la passphrase pertenece a la clave; si no, al host.
    const auth = host.auth;
    const savedKey = auth.type === "key" ? keys.find((k) => k.id === auth.key_id) : undefined;
    if (auth.type === "key" && !savedKey) return close(s, t("mock.hostKeyGone"), null);
    const needsSecret = savedKey
      ? savedKey.encrypted && !savedKey.passphrase_saved && !savedKey.passphrase_shared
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
        if (answer.secret === null) return close(s, t("mock.authCancelled"), null);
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
        if (attempt >= 2) return close(s, t("mock.authTooMany"), null);
        retry = true;
      }
    }

    s.emit({ type: "status", stage: "connected", endpoint_label: endpoint.label });
    host.last_connected = nowSeconds();
    sim.emitVault();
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
    if (!s?.sftp) throw t("mock.sftpSessionGone");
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
      const created: Host = {
        id: uuid(),
        team_id: teamId,
        ...base,
        password_saved: false,
        last_connected: null,
      };
      hosts.push(created);
      return clone(created);
    },
    async hostDelete(id) {
      const i = hosts.findIndex((h) => h.id === id);
      if (i < 0) throw t("mock.hostNotFound");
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
      if (!input.name.trim()) throw t("mock.nameEmpty");
      const c = input.id ? (categories.find((x) => x.id === input.id) ?? null) : null;
      if (input.id && !c) throw t("mock.categoryNotFound");
      const teamId = writableTeam(c, input.team_id);
      const parent = categories.find((x) => x.id === input.parent_id);
      if (parent && parent.team_id !== teamId) throw t("mock.parentCategoryOtherTeam");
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
      if (i < 0) throw t("mock.categoryNotFound");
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
        passphrase_shared: false,
        // Como si junto a la privada hubiera un `<archivo>.pub`.
        public_key: fakePublicKey("ssh-ed25519", name, name),
      };
      keys.push(key);
      sim.touch();
      return clone(key);
    },
    async keyRename(id, name) {
      if (!name.trim()) throw t("mock.nameEmpty");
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
    async keyAdd(teamId, name, privateKey, publicKey) {
      const team = sim.resolveTeam(teamId);
      sim.assertWritable(team);
      if (!name.trim()) throw t("mock.nameEmpty");
      const text = privateKey.trim();
      if (!/^-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+-----END [A-Z ]*PRIVATE KEY-----$/.test(text)) {
        throw t("mock.privateKeyInvalid");
      }
      const given = publicKey?.trim() || null;
      if (given) checkPublicKey(given);
      await sleep(300);
      const encrypted = /ENCRYPTED/.test(text);
      // Simulación: de una PEM antigua cifrada no se puede deducir la pública.
      const legacy = encrypted && !text.startsWith("-----BEGIN OPENSSH");
      const keyType = given
        ? given.split(/\s+/)[0]
        : legacy
          ? null
          : text.includes("RSA")
            ? "ssh-rsa"
            : "ssh-ed25519";
      const fingerprint = keyType ? fakeFingerprint(text) : null;
      const existing = fingerprint
        ? keys.find((k) => k.team_id === team && k.fingerprint === fingerprint)
        : undefined;
      if (existing) return clone(existing);
      const key: SshKey = {
        id: uuid(),
        team_id: team,
        name: name.trim(),
        key_type: keyType,
        fingerprint,
        encrypted,
        passphrase_saved: false,
        passphrase_shared: false,
        public_key: given ?? (keyType ? fakePublicKey(keyType, name, text) : null),
      };
      keys.push(key);
      sim.touch();
      return clone(key);
    },
    async keySetPassphrase(id, passphrase) {
      const k = findKey(id);
      sim.assertWritable(k.team_id);
      if (passphrase !== null && !k.encrypted) throw t("mock.keyNoPassphrase");
      // Simulación: «mal» es la passphrase que no abre ninguna clave.
      if (passphrase === "mal") throw t("mock.keyWrongPassphrase");
      k.passphrase_shared = passphrase !== null;
      sim.touch();
      return clone(k);
    },
    async keyGenerate(teamId, name, algorithm: KeyAlgorithm, passphrase, keepPassphrase) {
      const team = sim.resolveTeam(teamId);
      sim.assertWritable(team);
      if (!name.trim()) throw t("mock.nameEmpty");
      const keyType = KEY_TYPE[algorithm];
      if (!keyType) throw t("mock.algorithmUnsupported");
      await sleep(algorithm.startsWith("rsa") ? 2500 : 500);
      const seed = `${name}:${algorithm}:${uuid()}`;
      const key: SshKey = {
        id: uuid(),
        team_id: team,
        name: name.trim(),
        key_type: keyType,
        fingerprint: fakeFingerprint(seed),
        encrypted: Boolean(passphrase),
        passphrase_saved: false,
        passphrase_shared: Boolean(passphrase) && keepPassphrase,
        public_key: fakePublicKey(keyType, name, seed),
      };
      keys.push(key);
      sim.touch();
      return clone(key);
    },
    async keySetPublic(id, publicKey) {
      const k = findKey(id);
      sim.assertWritable(k.team_id);
      const line = publicKey.trim();
      checkPublicKey(line);
      k.public_key = line;
      k.key_type = line.split(/\s+/)[0];
      k.fingerprint ??= fakeFingerprint(line);
      sim.touch();
      return clone(k);
    },
    async keyDelete(id) {
      sim.assertWritable(findKey(id).team_id);
      // Los hosts que la usaban pasan a contraseña.
      for (const h of hosts) {
        if (h.auth.type === "key" && h.auth.key_id === id) h.auth = { type: "password" };
      }
      keys.splice(keys.findIndex((k) => k.id === id), 1);
      sim.touch();
    },

    async hostSetCategory(id, categoryId) {
      const h = findHost(id);
      sim.assertWritable(h.team_id);
      if (categoryId !== null) {
        const category = categories.find((c) => c.id === categoryId);
        if (!category) throw t("mock.categoryNotFound");
        if (category.team_id !== h.team_id) throw t("mock.categoryOtherTeam");
      }
      h.category_id = categoryId;
      sim.touch();
      return clone(h);
    },
    async hostDuplicate(id, name) {
      const h = findHost(id);
      sim.assertWritable(h.team_id);
      if (!name.trim()) throw t("mock.nameEmpty");
      const copy: Host = {
        ...clone(h),
        id: uuid(),
        name: name.trim(),
        endpoints: h.endpoints.map((e) => ({ ...e, id: uuid() })),
        last_connected: null,
      };
      hosts.push(copy);
      sim.touch();
      return clone(copy);
    },
    async hostPublish(id, teamId) {
      const h = findHost(id);
      const team = sim.resolveTeam(teamId);
      if (team === h.team_id) throw t("mock.hostAlreadyInTeam");
      sim.assertWritable(team);
      await sleep(300);
      let auth = clone(h.auth);
      if (auth.type === "key") {
        const keyId = auth.key_id;
        const source = keys.find((k) => k.id === keyId);
        if (!source) throw t("mock.hostKeyGone");
        // Si el team de destino ya tiene esa clave (misma huella), se reutiliza.
        let target = source.fingerprint
          ? keys.find((k) => k.team_id === team && k.fingerprint === source.fingerprint)
          : undefined;
        if (!target) {
          target = { ...clone(source), id: uuid(), team_id: team, passphrase_saved: false };
          keys.push(target);
        }
        auth = { type: "key", key_id: target.id };
      }
      const copy: Host = {
        ...clone(h),
        id: uuid(),
        team_id: team,
        category_id: null,
        endpoints: h.endpoints.map((e) => ({ ...e, id: uuid() })),
        auth,
        password_saved: false,
        last_connected: null,
      };
      hosts.push(copy);
      sim.touch();
      return clone(copy);
    },

    async exportVault(teamId, password) {
      if (password.length < 10) throw t("mock.passwordTooShort");
      const scope = teamId === null ? null : sim.resolveTeam(teamId);
      await sleep(600); // derivación de clave
      if (pickCancelled()) return null;
      const inScope = <T extends { team_id: Id }>(list: T[]) =>
        clone(list.filter((x) => scope === null || x.team_id === scope));
      const name = scope === null ? "todo" : (teams.find((t) => t.id === scope)?.name ?? "team");
      const path = `/simulado/Documentos/sshpro-${name.toLowerCase().replace(/\s+/g, "-")}.sshpro`;
      files.set(path, {
        password,
        categories: inScope(categories),
        hosts: inScope(hosts),
        keys: inScope(keys),
      });
      lastExport = path;
      return path;
    },
    async importPick() {
      await sleep(200);
      if (pickCancelled()) return null;
      return lastExport ?? SAMPLE_EXPORT;
    },
    async importVault(path, teamId, password) {
      const team = sim.resolveTeam(teamId);
      sim.assertWritable(team);
      const file = files.get(path);
      if (!file) throw t("mock.fileUnreadable");
      await sleep(600);
      if (file.password !== password) {
        throw t("mock.wrongPasswordOrDamaged");
      }
      const summary: ImportSummary = { categories: 0, hosts: 0, keys: 0 };
      const categoryIds = new Map<Id, Id>(file.categories.map((c) => [c.id, uuid()]));
      for (const c of file.categories) {
        categories.push({
          id: categoryIds.get(c.id)!,
          team_id: team,
          name: c.name,
          parent_id: (c.parent_id && categoryIds.get(c.parent_id)) || null,
        });
        summary.categories++;
      }
      const keyIds = new Map<Id, Id>();
      for (const k of file.keys) {
        const existing = k.fingerprint
          ? keys.find((x) => x.team_id === team && x.fingerprint === k.fingerprint)
          : undefined;
        if (existing) {
          keyIds.set(k.id, existing.id);
          continue;
        }
        const id = uuid();
        keyIds.set(k.id, id);
        keys.push({ ...clone(k), id, team_id: team, passphrase_saved: false });
        summary.keys++;
      }
      for (const h of file.hosts) {
        const mapped = h.auth.type === "key" ? keyIds.get(h.auth.key_id) : undefined;
        hosts.push({
          ...clone(h),
          id: uuid(),
          team_id: team,
          category_id: (h.category_id && categoryIds.get(h.category_id)) || null,
          endpoints: h.endpoints.map((e) => ({ ...e, id: uuid() })),
          auth: h.auth.type === "key" ? (mapped ? { type: "key", key_id: mapped } : { type: "password" }) : clone(h.auth),
          password_saved: false,
          last_connected: null,
        });
        summary.hosts++;
      }
      sim.touch();
      return summary;
    },
    async appSetLanguage(language) {
      if (language !== "es" && language !== "en") throw t("mock.languageUnsupported");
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
    async mobileSessions() {},
    async mobileBackground() {},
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
    sftpDownloadTo: async (sessionId, remotePaths, localDir) =>
      sftp(sessionId).downloadTo(remotePaths, localDir),

    localHome: async () => mockLocal.home(),
    localRoots: async () => mockLocal.roots(),
    localList: (path) => mockLocal.list(path),

    async updateCheck() {
      await sleep(500);
      if (updateSim.checkError !== null) {
        const message = updateSim.checkError;
        updateSim.checkError = null;
        throw message;
      }
      return updateSim.available ? { ...updateSim.available } : null;
    },
    async updateInstall(onEvent) {
      if (!updateSim.available) throw t("mock.noUpdate");
      const total = 18 * 1024 * 1024 + 4321;
      const failAt = updateSim.installError !== null ? total * 0.4 : null;
      for (let downloaded = 0; downloaded < total; ) {
        await sleep(150);
        downloaded = Math.min(total, downloaded + 900_000 + Math.round(Math.random() * 600_000));
        onEvent({ type: "progress", downloaded, total: updateSim.totalKnown ? total : null });
        if (failAt !== null && downloaded >= failAt) {
          const message = updateSim.installError ?? "";
          updateSim.installError = null;
          throw message;
        }
      }
      onEvent({ type: "installing" });
      // El núcleo real reinicia la app aquí; el simulado no puede: resuelve sin más.
      await sleep(1500);
    },
  };
}
