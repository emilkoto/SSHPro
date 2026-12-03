// Parte simulada de «Cuenta, teams y sincronización» (docs/ipc.md).
// Reglas de la simulación:
//   · cualquier correo y contraseña (≥ 10) valen; una contraseña que empiece por
//     "incorrecta" falla, y el código de invitación "caducado" también;
//   · un correo que empiece por "admin" es administrador del servidor;
//   · un servidor cuya URL contenga "inalcanzable" no responde;
//   · solo existen como usuarios ana@, luis@ y marta@ejemplo.net;
//   · iniciar sesión trae dos teams compartidos (uno de solo lectura);
//   · en la consola: __sshproMock.setOffline(true|false) y __sshproMock.remoteChange().
import type { Backend } from "./backend";
import { clone, fakeFingerprint, randomCode, sleep, uuid } from "./mockUtil";
import type {
  AccountState,
  Category,
  Host,
  Id,
  Member,
  SshKey,
  SyncStatus,
  Team,
} from "./types";

export type MockStore = { teams: Team[]; categories: Category[]; hosts: Host[]; keys: SshKey[] };

type AccountCommands = Pick<
  Backend,
  | "accountGet"
  | "serversSet"
  | "serverCheck"
  | "accountRegister"
  | "accountLogin"
  | "accountLogout"
  | "syncStatus"
  | "syncNow"
  | "teamCreate"
  | "teamRename"
  | "teamMembers"
  | "teamAddMember"
  | "inviteCreate"
  | "onSyncStatus"
  | "onVaultChanged"
>;

const LOCAL_SYNC: SyncStatus = {
  state: "local",
  pending: 0,
  conflicts: 0,
  last_sync: null,
  message: null,
  server: null,
};

const DIRECTORY = ["ana@ejemplo.net", "luis@ejemplo.net", "marta@ejemplo.net"];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const now = () => Math.floor(Date.now() / 1000);

export function newPersonalTeam(): Team {
  return { id: uuid(), name: "Personal", personal: true, role: "admin" };
}

function validUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
  } catch {
    return false;
  }
}

export function createMockAccount(store: MockStore) {
  let account: AccountState = {
    signed_in: false,
    needs_login: false,
    email: null,
    is_server_admin: false,
    device_name: "Equipo de pruebas",
    key_fingerprint: null,
    servers: ["https://sync.ejemplo.net", "http://10.8.0.1:8080"],
  };
  let sync: SyncStatus = { ...LOCAL_SYNC };
  let userId: Id | null = null;
  let offline = false;
  let generation = 0; // cambia al cerrar sesión: invalida ciclos en curso
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remoteCount = 0;
  const members = new Map<Id, Member[]>();
  const syncListeners = new Set<(s: SyncStatus) => void>();
  const vaultListeners = new Set<() => void>();

  const emitSync = (patch: Partial<SyncStatus>) => {
    sync = { ...sync, ...patch };
    const snapshot = clone(sync);
    for (const cb of syncListeners) setTimeout(() => cb(snapshot), 0);
  };
  const emitVault = () => {
    for (const cb of vaultListeners) setTimeout(cb, 0);
  };

  const reachable = () =>
    offline ? null : (account.servers.find((s) => !s.includes("inalcanzable")) ?? null);

  const member = (email: string, role: Member["role"], id: Id = uuid()): Member => ({
    user_id: id,
    email,
    role,
    key_fingerprint: fakeFingerprint(`user:${email}`),
    added_at: new Date().toISOString(),
  });

  function requireSession() {
    if (!account.signed_in) throw "Hace falta iniciar sesión";
  }
  function requireNetwork(): string {
    if (account.servers.length === 0) throw "Configura al menos un servidor";
    const server = reachable();
    if (!server) throw "Ningún servidor responde";
    return server;
  }
  function findTeam(id: Id): Team {
    const team = store.teams.find((t) => t.id === id);
    if (!team) throw "Team no encontrado";
    return team;
  }
  function requireTeamAdmin(team: Team) {
    if (team.role !== "admin") throw "Solo un administrador del team puede hacer esto";
  }

  function seedSharedTeams(email: string) {
    if (store.teams.some((t) => !t.personal)) return;
    const infra: Team = { id: uuid(), name: "Infraestructura", personal: false, role: "member" };
    const acme: Team = { id: uuid(), name: "Cliente Acme", personal: false, role: "readonly" };
    store.teams.push(infra, acme);
    const self = (role: Member["role"]) => member(email, role, userId ?? uuid());
    members.set(infra.id, [member("ana@ejemplo.net", "admin"), member("luis@ejemplo.net", "member"), self("member")]);
    members.set(acme.id, [member("ana@ejemplo.net", "admin"), self("readonly")]);

    const key: SshKey = {
      id: uuid(),
      team_id: infra.id,
      name: "infra_ed25519",
      key_type: "ssh-ed25519",
      fingerprint: fakeFingerprint("infra_ed25519"),
      encrypted: false,
      passphrase_saved: false,
    };
    store.keys.push(key);
    const edge: Category = { id: uuid(), team_id: infra.id, name: "Borde", parent_id: null };
    const acmeProd: Category = { id: uuid(), team_id: acme.id, name: "Producción", parent_id: null };
    store.categories.push(edge, acmeProd);
    const host = (team: Team, category: Category | null, name: string, address: string, auth: Host["auth"]): Host => ({
      id: uuid(),
      team_id: team.id,
      name,
      category_id: category?.id ?? null,
      endpoints: [{ id: uuid(), label: "VPN1", address, port: 22 }],
      username: "ops",
      auth,
      tags: [],
      notes: "",
      password_saved: false,
    });
    store.hosts.push(
      host(infra, edge, "proxy-01", "10.8.1.10", { type: "key", key_id: key.id }),
      host(infra, edge, "proxy-02", "10.8.1.11", { type: "key", key_id: key.id }),
      host(infra, null, "bastion", "10.8.1.2", { type: "password" }),
      host(acme, acmeProd, "acme-web", "10.20.0.5", { type: "password" }),
    );
  }

  /** Un ciclo de sincronización: syncing → synced (u offline). */
  async function cycle(firstLogin = false) {
    if (!account.signed_in) return;
    const mine = generation;
    const server = reachable();
    if (!server) {
      emitSync({ state: "offline", message: "Ningún servidor responde", server: null });
      return;
    }
    emitSync({ state: "syncing", message: null, server });
    await sleep(900);
    if (mine !== generation) return;
    if (firstLogin && account.email) {
      seedSharedTeams(account.email);
      emitVault();
    }
    emitSync({ state: "synced", pending: 0, last_sync: now(), message: null, server });
  }

  function signIn(email: string, server: string) {
    userId = uuid();
    account = {
      ...account,
      signed_in: true,
      needs_login: false,
      email,
      is_server_admin: email.toLowerCase().startsWith("admin"),
      key_fingerprint: fakeFingerprint(`user:${email}`),
    };
    members.set(store.teams[0].id, [member(email, "admin", userId)]);
    emitSync({ ...LOCAL_SYNC, state: "syncing", server });
  }

  function checkCredentials(email: string, password: string) {
    if (!EMAIL.test(email)) throw "El correo no es válido";
    if (password.length < 10) throw "La contraseña debe tener al menos 10 caracteres";
  }

  const commands: AccountCommands = {
    async accountGet() {
      return clone(account);
    },
    async serversSet(servers) {
      for (const url of servers) {
        if (!validUrl(url)) throw `URL no válida: ${url}`;
      }
      account = { ...account, servers: [...servers] };
      return clone(account);
    },
    async serverCheck(url) {
      await sleep(500);
      if (!validUrl(url)) throw "URL no válida";
      if (offline || url.includes("inalcanzable")) throw "No se pudo conectar: tiempo de espera agotado";
      return { version: "0.3.1" };
    },
    async accountRegister(email, password, inviteToken) {
      await sleep(1200);
      if (account.signed_in) throw "Ya hay una sesión iniciada";
      const server = requireNetwork();
      checkCredentials(email, password);
      if (!inviteToken.trim()) throw "Hace falta un código de invitación";
      if (inviteToken.trim() === "caducado") throw "La invitación no es válida o ha caducado";
      signIn(email, server);
      void cycle();
      return { recovery_key: randomCode(8, 4) };
    },
    async accountLogin(email, password) {
      await sleep(1000);
      if (account.signed_in) throw "Ya hay una sesión iniciada";
      const server = requireNetwork();
      checkCredentials(email, password);
      if (password.startsWith("incorrecta")) throw "Correo o contraseña incorrectos";
      signIn(email, server);
      void cycle(true);
      return clone(account);
    },
    async accountLogout(force) {
      requireSession();
      if (sync.pending > 0 && !force) {
        throw "Hay cambios sin sincronizar: se perderían al cerrar sesión";
      }
      await sleep(300);
      generation++;
      clearTimeout(timer);
      // Se borran los datos locales de la cuenta: queda un team personal vacío.
      store.teams.splice(0, store.teams.length, newPersonalTeam());
      store.categories.length = 0;
      store.hosts.length = 0;
      store.keys.length = 0;
      members.clear();
      userId = null;
      account = { ...account, signed_in: false, email: null, is_server_admin: false, key_fingerprint: null };
      emitSync({ ...LOCAL_SYNC });
      emitVault();
    },

    async syncStatus() {
      return clone(sync);
    },
    async syncNow() {
      void cycle();
    },

    async teamCreate(name) {
      requireSession();
      requireNetwork();
      await sleep(800);
      if (!name.trim()) throw "El nombre no puede estar vacío";
      const team: Team = { id: uuid(), name: name.trim(), personal: false, role: "admin" };
      store.teams.push(team);
      members.set(team.id, [member(account.email ?? "", "admin", userId ?? uuid())]);
      return clone(team);
    },
    async teamRename(id, name) {
      requireSession();
      requireNetwork();
      const team = findTeam(id);
      if (team.personal) throw "El team personal no se puede renombrar";
      requireTeamAdmin(team);
      if (!name.trim()) throw "El nombre no puede estar vacío";
      await sleep(500);
      team.name = name.trim();
      return clone(team);
    },
    async teamMembers(teamId) {
      requireSession();
      requireNetwork();
      findTeam(teamId);
      await sleep(400);
      return clone(members.get(teamId) ?? []);
    },
    async teamAddMember(teamId, email, role) {
      requireSession();
      requireNetwork();
      const team = findTeam(teamId);
      if (team.personal) throw "El team personal no se comparte";
      requireTeamAdmin(team);
      await sleep(900);
      const address = email.trim().toLowerCase();
      if (!DIRECTORY.includes(address)) throw `No existe ningún usuario con el correo ${address}`;
      const list = members.get(teamId) ?? [];
      if (list.some((m) => m.email === address)) throw "Ese usuario ya es miembro del team";
      const added = member(address, role);
      members.set(teamId, [...list, added]);
      return clone(added);
    },
    async inviteCreate(email) {
      requireSession();
      requireNetwork();
      if (!account.is_server_admin) throw "Solo el administrador del servidor puede crear invitaciones";
      if (!EMAIL.test(email)) throw "El correo no es válido";
      await sleep(600);
      return {
        token: `inv_${randomCode(4, 5)}`,
        expires_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
      };
    },

    // Cada suscripción es independiente aunque se repita el mismo callback.
    async onSyncStatus(cb) {
      const listener = (s: SyncStatus) => cb(s);
      syncListeners.add(listener);
      return () => void syncListeners.delete(listener);
    },
    async onVaultChanged(cb) {
      const listener = () => cb();
      vaultListeners.add(listener);
      return () => void vaultListeners.delete(listener);
    },
  };

  if (typeof window !== "undefined") {
    Object.assign(window, {
      __sshproMock: {
        setOffline(value: boolean) {
          offline = value;
          void cycle();
        },
        /** Simula un cambio hecho por un compañero que llega con la sincronización. */
        remoteChange() {
          const team = store.teams.find((t) => !t.personal) ?? store.teams[0];
          store.hosts.push({
            id: uuid(),
            team_id: team.id,
            name: `remoto-${++remoteCount}`,
            category_id: null,
            endpoints: [{ id: uuid(), label: "VPN1", address: `10.8.9.${remoteCount}`, port: 22 }],
            username: "ops",
            auth: { type: "password" },
            tags: ["remoto"],
            notes: "Añadido por la sincronización simulada.",
            password_saved: false,
          });
          emitVault();
        },
      },
    });
  }

  return {
    commands,
    /** Team de un elemento nuevo: el indicado o el personal. */
    resolveTeam(teamId: Id | null | undefined): Id {
      return teamId ? findTeam(teamId).id : store.teams[0].id;
    },
    /** Toda escritura en un team de solo lectura falla. */
    assertWritable(teamId: Id) {
      if (findTeam(teamId).role === "readonly") {
        throw "Este team es de solo lectura: no puedes modificarlo";
      }
    },
    /** Anota un cambio local y programa un ciclo de sincronización. */
    touch() {
      if (!account.signed_in) return;
      emitSync({ pending: sync.pending + 1 });
      clearTimeout(timer);
      timer = setTimeout(() => void cycle(), 700);
    },
  };
}
