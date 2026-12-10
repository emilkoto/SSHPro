// Validación en cliente, espejo de la del núcleo (docs/ipc.md):
// nombre y usuario no vacíos, al menos un endpoint, puerto válido.
import { t } from "./i18n";
import type { AuthMethod, Host, HostInput, Id, SshKey } from "./ipc";

export type EndpointDraft = {
  key: string; // clave local para React; no se envía
  id?: Id;
  label: string;
  address: string;
  port: string;
};

export type HostDraft = {
  id?: Id;
  name: string;
  category_id: Id | null;
  username: string;
  authType: AuthMethod["type"];
  keyId: Id | null;
  keyPath: string;
  tagsText: string;
  notes: string;
  endpoints: EndpointDraft[];
};

export type HostErrors = {
  name?: string;
  username?: string;
  keyId?: string;
  keyPath?: string;
  endpoints?: string;
  endpointRows: Record<string, { address?: string; port?: string }>;
};

let draftKey = 0;
export const newEndpointDraft = (label = ""): EndpointDraft => ({
  key: `e${++draftKey}`,
  label,
  address: "",
  port: "22",
});

export function draftFromHost(
  host: Host | null,
  categoryId: Id | null,
  keys: SshKey[],
): HostDraft {
  if (!host) {
    return {
      name: "",
      category_id: categoryId,
      username: "",
      // Con alguna clave guardada, esa es la opción normal para un host nuevo.
      authType: keys.length > 0 ? "key" : "password",
      keyId: keys.length === 1 ? keys[0].id : null,
      keyPath: "",
      tagsText: "",
      notes: "",
      endpoints: [newEndpointDraft(t("validation.defaultEndpointLabel"))],
    };
  }
  return {
    id: host.id,
    name: host.name,
    category_id: host.category_id,
    username: host.username,
    authType: host.auth.type,
    keyId: host.auth.type === "key" ? host.auth.key_id : null,
    keyPath: host.auth.type === "key_file" ? host.auth.path : "",
    tagsText: host.tags.join(", "),
    notes: host.notes,
    endpoints: host.endpoints.map((e) => ({
      key: `e${++draftKey}`,
      id: e.id,
      label: e.label,
      address: e.address,
      port: String(e.port),
    })),
  };
}

export function parsePort(text: string): number | null {
  if (!/^\d{1,5}$/.test(text.trim())) return null;
  const n = Number(text.trim());
  return n >= 1 && n <= 65535 ? n : null;
}

export function parseTags(text: string): string[] {
  const seen = new Set<string>();
  for (const raw of text.split(",")) {
    const tag = raw.trim();
    if (tag) seen.add(tag);
  }
  return [...seen];
}

export function validateHostDraft(d: HostDraft): HostErrors {
  const errors: HostErrors = { endpointRows: {} };
  if (!d.name.trim()) errors.name = t("validation.nameRequired");
  if (!d.username.trim()) errors.username = t("validation.usernameRequired");
  if (d.authType === "key" && !d.keyId) errors.keyId = t("validation.keyRequired");
  if (d.authType === "key_file" && !d.keyPath.trim()) {
    errors.keyPath = t("validation.keyPathRequired");
  }
  if (d.endpoints.length === 0) errors.endpoints = t("validation.endpointRequired");
  for (const e of d.endpoints) {
    const row: { address?: string; port?: string } = {};
    if (!e.address.trim()) row.address = t("validation.addressRequired");
    else if (/\s/.test(e.address.trim())) row.address = t("validation.addressNoSpaces");
    if (parsePort(e.port) === null) row.port = t("validation.portRange");
    if (row.address || row.port) errors.endpointRows[e.key] = row;
  }
  return errors;
}

export function hasErrors(e: HostErrors): boolean {
  return Boolean(
    e.name || e.username || e.keyId || e.keyPath || e.endpoints || Object.keys(e.endpointRows).length > 0,
  );
}

/** Solo debe llamarse con un borrador ya validado. */
export function draftToInput(d: HostDraft): HostInput {
  return {
    ...(d.id ? { id: d.id } : {}),
    name: d.name.trim(),
    category_id: d.category_id,
    username: d.username.trim(),
    auth:
      d.authType === "key" && d.keyId
        ? { type: "key", key_id: d.keyId }
        : d.authType === "key_file"
          ? { type: "key_file", path: d.keyPath.trim() }
          : { type: "password" },
    tags: parseTags(d.tagsText),
    notes: d.notes,
    endpoints: d.endpoints.map((e) => ({
      ...(e.id ? { id: e.id } : {}),
      label: e.label.trim(),
      address: e.address.trim(),
      port: parsePort(e.port) ?? 22,
    })),
  };
}

export function shortFingerprint(fp: string | null): string {
  if (!fp) return "";
  const body = fp.replace(/^SHA256:/, "");
  return body.length > 14 ? `${body.slice(0, 8)}…${body.slice(-4)}` : body;
}

/** Texto de una clave para listas: nombre · tipo · huella corta. */
export function keySummary(k: SshKey): string {
  return [k.name, k.key_type ?? (k.encrypted ? t("validation.keyProtected") : null), shortFingerprint(k.fingerprint)]
    .filter(Boolean)
    .join(" · ");
}
