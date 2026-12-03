import type { Host, Id } from "../ipc";
import { IconEdit, IconPlug, IconSplitRight, IconTrash } from "../icons";
import type { MenuItem } from "./ContextMenu";

export type HostActions = {
  onOpenHost: (host: Host, endpointId: Id | null) => void;
  onEditHost: (host: Host) => void;
  onDeleteHost: (host: Host) => void;
  /** Solo cuando hay una pestaña de terminal activa donde dividir. */
  onOpenHostInSplit?: (host: Host) => void;
};

export function endpointText(e: { label: string; address: string; port: number }): string {
  const target = e.port === 22 ? e.address : `${e.address}:${e.port}`;
  return e.label ? `${e.label} · ${target}` : target;
}

/** Solo las opciones de conexión: automático + un endpoint concreto. */
export function connectMenuItems(host: Host, a: HostActions): MenuItem[] {
  const items: MenuItem[] = [
    {
      label: host.endpoints.length > 1 ? "Conectar (automático)" : "Conectar",
      icon: <IconPlug />,
      onSelect: () => a.onOpenHost(host, null),
    },
  ];
  if (host.endpoints.length > 1) {
    items.push({ kind: "heading", label: "Conectar por…" });
    for (const e of host.endpoints) {
      items.push({ label: endpointText(e), onSelect: () => a.onOpenHost(host, e.id) });
    }
  }
  return items;
}

export function hostMenuItems(host: Host, a: HostActions): MenuItem[] {
  const split = a.onOpenHostInSplit;
  return [
    ...connectMenuItems(host, a),
    ...(split
      ? [
          {
            label: "Abrir en panel dividido",
            icon: <IconSplitRight />,
            onSelect: () => split(host),
          },
        ]
      : []),
    { kind: "separator" },
    { label: "Editar…", icon: <IconEdit />, onSelect: () => a.onEditHost(host) },
    { label: "Eliminar…", icon: <IconTrash />, danger: true, onSelect: () => a.onDeleteHost(host) },
  ];
}
