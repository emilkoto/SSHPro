// Parte simulada de «Cuenta, teams y sincronización» y «Administración de usuarios» (docs/ipc.md).
// Reglas de la simulación:
//   · el «servidor» vive en memoria: usuarios y teams compartidos sobreviven a cerrar sesión,
//     no a recargar la página;
//   · un correo desconocido entra con cualquier contraseña (≥ 10) y queda dado de alta;
//     si empieza por "admin" es administrador del servidor (y administra «Infraestructura»);
//   · un usuario creado o restablecido desde el panel de administración solo entra con su
//     contraseña temporal y debe cambiarla (must_change_password);
//   · ya existen ana@, luis@, marta@ y pablo@ejemplo.net (desactivado), y
//     nueva@ejemplo.net, pendiente de primer acceso con la contraseña "temporal-12345";
//   · una contraseña que empiece por "incorrecta" falla, y el código de arranque "caducado" también;
//   · un servidor cuya URL contenga "inalcanzable" no responde;
//   · en la consola: __sshproMock.setOffline(true|false) y __sshproMock.remoteChange().
import type { Backend } from "./backend";
import { clone, fakeFingerprint, randomCode, sleep, uuid } from "./mockUtil";
import type {
  AccountState,
  AdminUser,
  Category,
  Host,
  Id,
  Member,
  Role,
  SshKey,
  SyncStatus,
  Team,
  TeamGrant,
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
  | "accountSetPassword"
  | "syncStatus"
  | "syncNow"
  | "teamCreate"
  | "teamRename"
  | "teamMembers"
  | "teamAddMember"
  | "teamRemoveMember"
  | "teamSetRole"
  | "teamDelete"
  | "inviteCreate"
  | "adminUsers"
  | "adminUserCreate"
  | "adminUserUpdate"
  | "adminUserReset"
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

const ROLES: Role[] = ["admin", "member", "readonly"];
const MUST_CHANGE = "Elige tu contraseña para empezar a sincronizar";

/** Usuario en el «servidor». `password` null = vale cualquiera (usuarios de ejemplo). */
type ServerUser = Omit<AdminUser, "team_ids"> & {
  password: string | null;
  /** Teams que el administrador que consulta no ve. */
  hidden_teams: Id[];
  /** Ya tiene sus teams asignados: no recibe los de ejemplo al entrar. */
  provisioned: boolean;
};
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
    must_change_password: false,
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
  let keyCount = 0;
  // Estado del «servidor»: sobrevive a cerrar sesión.
  const users: ServerUser[] = [];
  const serverTeams = new Map<Id, string>();
  const members = new Map<Id, Member[]>();
  /** Contenido de los teams compartidos mientras no está en la bóveda local. */
  const archive: Omit<MockStore, "teams"> = { categories: [], hosts: [], keys: [] };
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

  function newUser(email: string, patch: Partial<ServerUser> = {}): ServerUser {
    const user: ServerUser = {
      user_id: uuid(),
      email,
      is_server_admin: false,
      disabled: false,
      must_change_password: false,
      created_at: new Date().toISOString(),
      key_fingerprint: fakeFingerprint(`user:${email}`),
      password: null,
      hidden_teams: [],
      provisioned: false,
      ...patch,
    };
    users.push(user);
    return user;
  }
  const findUserByEmail = (email: string) =>
    users.find((u) => u.email === email.trim().toLowerCase());
  function findUser(id: Id): ServerUser {
    const user = users.find((u) => u.user_id === id);
    if (!user) throw "Usuario no encontrado";
    return user;
  }
  const member = (user: ServerUser, role: Role, addedAt = new Date().toISOString()): Member => ({
    user_id: user.user_id,
    email: user.email,
    role,
    key_fingerprint: user.key_fingerprint,
    added_at: addedAt,
  });
  const roleIn = (teamId: Id, id: Id): Role | null =>
    members.get(teamId)?.find((m) => m.user_id === id)?.role ?? null;
  function setMembership(teamId: Id, user: ServerUser, role: Role): Member {
    const list = members.get(teamId) ?? [];
    const previous = list.find((m) => m.user_id === user.user_id);
    const next = member(user, role, previous?.added_at);
    members.set(teamId, previous ? list.map((m) => (m === previous ? next : m)) : [...list, next]);
    return next;
  }
  const toAdminUser = (u: ServerUser): AdminUser => ({
    user_id: u.user_id,
    email: u.email,
    is_server_admin: u.is_server_admin,
    disabled: u.disabled,
    must_change_password: u.must_change_password,
    created_at: u.created_at,
    key_fingerprint: u.key_fingerprint,
    team_ids: [
      ...[...serverTeams.keys()].filter((id) => roleIn(id, u.user_id) !== null),
      ...u.hidden_teams,
    ],
  });
  /** Clave personal nueva: cambia la huella allí donde aparece. */
  function regenerateKey(user: ServerUser) {
    user.key_fingerprint = fakeFingerprint(`user:${user.email}:${++keyCount}`);
    for (const [teamId, list] of members) {
      members.set(
        teamId,
        list.map((m) =>
          m.user_id === user.user_id ? { ...m, key_fingerprint: user.key_fingerprint } : m,
        ),
      );
    }
  }

  function requireSession() {
    if (!account.signed_in) throw "Hace falta iniciar sesión";
    if (account.must_change_password) throw "Antes tienes que elegir tu contraseña";
  }
  function requireNetwork(): string {
    if (account.servers.length === 0) throw "Configura al menos un servidor";
    const server = reachable();
    if (!server) throw "Ningún servidor responde";
    return server;
  }
  function requireServerAdmin() {
    requireSession();
    requireNetwork();
    if (!account.is_server_admin) throw "Solo un administrador del servidor puede gestionar usuarios";
  }
  function findTeam(id: Id): Team {
    const team = store.teams.find((t) => t.id === id);
    if (!team) throw "Team no encontrado";
    return team;
  }
  function requireTeamAdmin(team: Team) {
    if (team.role !== "admin") throw "Solo un administrador del team puede hacer esto";
  }
  function sharedTeamAdmin(id: Id): Team {
    requireSession();
    requireNetwork();
    const team = findTeam(id);
    if (team.personal) throw "No se puede hacer con el team personal";
    requireTeamAdmin(team);
    return team;
  }
  function checkPassword(password: string) {
    if (password.length < 10) throw "La contraseña debe tener al menos 10 caracteres";
  }
  function checkCredentials(email: string, password: string) {
    if (!EMAIL.test(email)) throw "El correo no es válido";
    checkPassword(password);
  }
  function checkGrants(grants: TeamGrant[]) {
    for (const g of grants) {
      const team = store.teams.find((t) => t.id === g.team_id);
      if (!team || team.personal || team.role !== "admin") {
        throw "Solo puedes asignar teams de los que eres administrador";
      }
      if (!ROLES.includes(g.role)) throw "Rol no válido";
    }
  }

  // Datos de ejemplo del servidor.
  (function seedServer() {
    const old = (days: number) => new Date(Date.now() - days * 86400_000).toISOString();
    const ana = newUser("ana@ejemplo.net", { provisioned: true, created_at: old(210) });
    const luis = newUser("luis@ejemplo.net", { provisioned: true, created_at: old(120) });
    const marta = newUser("marta@ejemplo.net", {
      provisioned: true,
      created_at: old(64),
      hidden_teams: [uuid(), uuid()],
    });
    newUser("pablo@ejemplo.net", { provisioned: true, disabled: true, created_at: old(300) });
    newUser("nueva@ejemplo.net", {
      provisioned: true,
      must_change_password: true,
      password: "temporal-12345",
      created_at: old(1),
    });

    const infra = uuid();
    const acme = uuid();
    serverTeams.set(infra, "Infraestructura");
    serverTeams.set(acme, "Cliente Acme");
    members.set(infra, [member(ana, "admin", old(200)), member(luis, "member", old(110))]);
    members.set(acme, [member(ana, "admin", old(90)), member(marta, "readonly", old(60))]);

    const key: SshKey = {
      id: uuid(),
      team_id: infra,
      name: "infra_ed25519",
      key_type: "ssh-ed25519",
      fingerprint: fakeFingerprint("infra_ed25519"),
      encrypted: false,
      passphrase_saved: false,
    };
    archive.keys.push(key);
    const edge: Category = { id: uuid(), team_id: infra, name: "Borde", parent_id: null };
    const acmeProd: Category = { id: uuid(), team_id: acme, name: "Producción", parent_id: null };
    archive.categories.push(edge, acmeProd);
    const host = (teamId: Id, category: Category | null, name: string, address: string, auth: Host["auth"]): Host => ({
      id: uuid(),
      team_id: teamId,
      name,
      category_id: category?.id ?? null,
      endpoints: [{ id: uuid(), label: "VPN1", address, port: 22 }],
      username: "ops",
      auth,
      tags: [],
      notes: "",
      password_saved: false,
    });
    archive.hosts.push(
      host(infra, edge, "proxy-01", "10.8.1.10", { type: "key", key_id: key.id }),
      host(infra, edge, "proxy-02", "10.8.1.11", { type: "key", key_id: key.id }),
      host(infra, null, "bastion", "10.8.1.2", { type: "password" }),
      host(acme, acmeProd, "acme-web", "10.20.0.5", { type: "password" }),
    );
  })();

  /** Mueve elementos entre la bóveda local y el «servidor». */
  function moveItems<T extends { team_id: Id }>(from: T[], to: T[], pick: (item: T) => boolean) {
    const moved = from.filter(pick);
    if (moved.length === 0) return;
    from.splice(0, from.length, ...from.filter((item) => !pick(item)));
    to.push(...moved);
  }
  const KINDS = ["categories", "hosts", "keys"] as const;

  /** Deja en la bóveda local los teams compartidos del usuario, con su contenido. */
  function loadTeams() {
    const user = users.find((u) => u.user_id === userId);
    if (!user) return;
    if (!user.provisioned) {
      // Primer acceso de un usuario de ejemplo: entra en los dos teams de muestra.
      user.provisioned = true;
      const [infra, acme] = [...serverTeams.keys()];
      if (infra) setMembership(infra, user, user.is_server_admin ? "admin" : "member");
      if (acme) setMembership(acme, user, "readonly");
    }
    const mine = new Map<Id, Role>();
    for (const id of serverTeams.keys()) {
      const role = roleIn(id, user.user_id);
      if (role) mine.set(id, role);
    }
    // Teams que ya no son suyos: fuera de la bóveda local.
    const lost = (item: { team_id: Id }) =>
      item.team_id !== store.teams[0].id && !mine.has(item.team_id);
    for (const kind of KINDS) moveItems<{ team_id: Id }>(store[kind], archive[kind], lost);
    store.teams.splice(1, store.teams.length, ...[...mine].map(([id, role]): Team => ({
      id,
      name: serverTeams.get(id) ?? "",
      personal: false,
      role,
    })));
    const gained = (item: { team_id: Id }) => mine.has(item.team_id);
    for (const kind of KINDS) moveItems<{ team_id: Id }>(archive[kind], store[kind], gained);
  }

  /** Un ciclo de sincronización: syncing → synced (u offline). */
  async function cycle() {
    if (!account.signed_in || account.must_change_password) return;
    const mine = generation;
    const server = reachable();
    if (!server) {
      emitSync({ state: "offline", message: "Ningún servidor responde", server: null });
      return;
    }
    emitSync({ state: "syncing", message: null, server });
    await sleep(900);
    if (mine !== generation) return;
    const before = store.teams.map((t) => `${t.id}:${t.role}:${t.name}`).join();
    loadTeams();
    if (before !== store.teams.map((t) => `${t.id}:${t.role}:${t.name}`).join()) emitVault();
    emitSync({ state: "synced", pending: 0, last_sync: now(), message: null, server });
  }

  function signIn(user: ServerUser, server: string) {
    userId = user.user_id;
    account = {
      ...account,
      signed_in: true,
      must_change_password: user.must_change_password,
      needs_login: false,
      email: user.email,
      is_server_admin: user.is_server_admin,
      key_fingerprint: user.key_fingerprint,
    };
    members.set(store.teams[0].id, [member(user, "admin")]);
    if (user.must_change_password) {
      // Sin sincronización hasta que elija su contraseña.
      emitSync({ ...LOCAL_SYNC, state: "error", message: MUST_CHANGE, server });
    } else {
      emitSync({ ...LOCAL_SYNC, state: "syncing", server });
      void cycle();
    }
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
      if (!inviteToken.trim()) throw "Hace falta el código de arranque del servidor";
      if (inviteToken.trim() === "caducado") throw "El código de arranque no es válido o ya se ha usado";
      if (findUserByEmail(email)) throw "Ya existe un usuario con ese correo";
      // Solo sirve para el primer administrador del servidor.
      const user = newUser(email.trim().toLowerCase(), { is_server_admin: true, password });
      signIn(user, server);
      return { recovery_key: randomCode(8, 4) };
    },
    async accountLogin(email, password) {
      await sleep(1000);
      if (account.signed_in) throw "Ya hay una sesión iniciada";
      const server = requireNetwork();
      checkCredentials(email, password);
      if (password.startsWith("incorrecta")) throw "Correo o contraseña incorrectos";
      const address = email.trim().toLowerCase();
      const user =
        findUserByEmail(address) ??
        newUser(address, { is_server_admin: address.startsWith("admin") });
      if (user.password !== null && user.password !== password) throw "Correo o contraseña incorrectos";
      if (user.disabled) throw "Esta cuenta está desactivada. Habla con el administrador del servidor.";
      signIn(user, server);
      return clone(account);
    },
    async accountLogout(force) {
      if (!account.signed_in) throw "Hace falta iniciar sesión";
      if (sync.pending > 0 && !force) {
        throw "Hay cambios sin sincronizar: se perderían al cerrar sesión";
      }
      await sleep(300);
      generation++;
      clearTimeout(timer);
      // Se borran los datos locales de la cuenta: queda un team personal vacío.
      // (Lo de los teams compartidos sigue en el «servidor».)
      const personal = store.teams[0].id;
      members.delete(personal);
      for (const kind of KINDS) {
        moveItems<{ team_id: Id }>(store[kind], archive[kind], (item) => item.team_id !== personal);
        store[kind].length = 0;
      }
      store.teams.splice(0, store.teams.length, newPersonalTeam());
      userId = null;
      account = {
        ...account,
        signed_in: false,
        must_change_password: false,
        needs_login: false,
        email: null,
        is_server_admin: false,
        key_fingerprint: null,
      };
      emitSync({ ...LOCAL_SYNC });
      emitVault();
    },
    async accountSetPassword(currentPassword, newPassword) {
      await sleep(1200);
      if (!account.signed_in) throw "Hace falta iniciar sesión";
      const server = requireNetwork();
      const user = users.find((u) => u.user_id === userId);
      if (!user || !account.must_change_password) throw "No hay ningún cambio de contraseña pendiente";
      if (user.password !== null && user.password !== currentPassword) {
        throw "La contraseña temporal no es correcta";
      }
      checkPassword(newPassword);
      if (newPassword === currentPassword) throw "La contraseña nueva debe ser distinta de la temporal";
      user.password = newPassword;
      user.must_change_password = false;
      regenerateKey(user);
      account = { ...account, must_change_password: false, key_fingerprint: user.key_fingerprint };
      emitSync({ ...LOCAL_SYNC, state: "syncing", server });
      void cycle();
      return { recovery_key: randomCode(8, 4) };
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
      serverTeams.set(team.id, team.name);
      const self = users.find((u) => u.user_id === userId);
      members.set(team.id, self ? [member(self, "admin")] : []);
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
      serverTeams.set(team.id, team.name);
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
      const user = findUserByEmail(address);
      if (!user) throw `No existe ningún usuario con el correo ${address}`;
      if (roleIn(teamId, user.user_id)) throw "Ese usuario ya es miembro del team";
      return clone(setMembership(teamId, user, role));
    },
    async teamRemoveMember(teamId, memberId) {
      const team = sharedTeamAdmin(teamId);
      if (memberId === userId) throw "No puedes quitarte a ti mismo del team";
      if (!roleIn(team.id, memberId)) throw "Ese usuario no es miembro del team";
      // Rotar la clave del team y recifrar sus elementos lleva un rato.
      await sleep(2200);
      members.set(team.id, (members.get(team.id) ?? []).filter((m) => m.user_id !== memberId));
    },
    async teamSetRole(teamId, memberId, role) {
      const team = sharedTeamAdmin(teamId);
      if (!ROLES.includes(role)) throw "Rol no válido";
      const current = roleIn(team.id, memberId);
      if (!current) throw "Ese usuario no es miembro del team";
      const admins = (members.get(team.id) ?? []).filter((m) => m.role === "admin");
      if (current === "admin" && role !== "admin" && admins.length === 1) {
        throw "El team debe conservar al menos un administrador";
      }
      await sleep(500);
      const updated = setMembership(team.id, findUser(memberId), role);
      if (memberId === userId) {
        team.role = role;
        emitVault();
      }
      return clone(updated);
    },
    async teamDelete(id) {
      const team = sharedTeamAdmin(id);
      await sleep(900);
      serverTeams.delete(team.id);
      members.delete(team.id);
      store.teams.splice(0, store.teams.length, ...store.teams.filter((t) => t.id !== team.id));
      for (const kind of KINDS) {
        const kept = (store[kind] as { team_id: Id }[]).filter((item) => item.team_id !== team.id);
        (store[kind] as { team_id: Id }[]).splice(0, store[kind].length, ...kept);
      }
      emitVault();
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

    async adminUsers() {
      requireServerAdmin();
      await sleep(500);
      return users.map(toAdminUser);
    },
    async adminUserCreate(email, password, isServerAdmin, teams) {
      requireServerAdmin();
      await sleep(1100);
      const address = email.trim().toLowerCase();
      checkCredentials(address, password);
      if (findUserByEmail(address)) throw "Ya existe un usuario con ese correo";
      checkGrants(teams);
      const user = newUser(address, {
        is_server_admin: isServerAdmin,
        must_change_password: true,
        password,
        provisioned: true,
      });
      for (const g of teams) setMembership(g.team_id, user, g.role);
      return toAdminUser(user);
    },
    async adminUserUpdate(id, disabled, isServerAdmin) {
      requireServerAdmin();
      await sleep(500);
      const user = findUser(id);
      if (user.user_id === userId) throw "No puedes cambiar tu propia cuenta desde aquí";
      if (disabled !== null) user.disabled = disabled;
      if (isServerAdmin !== null) user.is_server_admin = isServerAdmin;
      return toAdminUser(user);
    },
    async adminUserReset(id, password, teams) {
      requireServerAdmin();
      await sleep(1400);
      const user = findUser(id);
      if (user.user_id === userId) throw "No puedes restablecer tu propia cuenta";
      checkPassword(password);
      checkGrants(teams);
      // Pierde su team personal y sale de todos los teams salvo los indicados.
      for (const teamId of serverTeams.keys()) {
        members.set(teamId, (members.get(teamId) ?? []).filter((m) => m.user_id !== user.user_id));
      }
      user.hidden_teams = [];
      user.password = password;
      user.must_change_password = true;
      user.provisioned = true;
      regenerateKey(user);
      for (const g of teams) setMembership(g.team_id, user, g.role);
      return toAdminUser(user);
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
