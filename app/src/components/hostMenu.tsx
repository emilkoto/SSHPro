import type { Host, Id, Team } from "../ipc";
import {
  IconCopy,
  IconEdit,
  IconPlug,
  IconSftp,
  IconSplitRight,
  IconTrash,
  IconUsers,
} from "../icons";
import { t } from "../i18n";
import type { MenuItem } from "./ContextMenu";

export type HostActions = {
  onOpenHost: (host: Host, endpointId: Id | null) => void;
  /** Abre el explorador de archivos (SFTP) del host en una pestaña nueva. */
  onOpenSftp: (host: Host, endpointId: Id | null) => void;
  /** Sin estas acciones (team de solo lectura) el menú solo ofrece conectar. */
  onEditHost?: (host: Host) => void;
  onDeleteHost?: (host: Host) => void;
  onDuplicateHost?: (host: Host) => void;
  /** «Publicar en un team…»: solo se ofrece si `publishTeams` tiene alguno distinto del del host. */
  onPublishHost?: (host: Host) => void;
  /** Teams donde se puede escribir. */
  publishTeams?: Team[];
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
      label: host.endpoints.length > 1 ? t("menu.connectAuto") : t("menu.connect"),
      icon: <IconPlug />,
      onSelect: () => a.onOpenHost(host, null),
    },
  ];
  if (host.endpoints.length > 1) {
    items.push({ kind: "heading", label: t("menu.connectVia") });
    for (const e of host.endpoints) {
      items.push({ label: endpointText(e), onSelect: () => a.onOpenHost(host, e.id) });
    }
  }
  return items;
}

/** Como `connectMenuItems`, para el explorador de archivos. */
export function sftpMenuItems(host: Host, a: HostActions): MenuItem[] {
  const items: MenuItem[] = [
    {
      label: host.endpoints.length > 1 ? t("menu.sftpAuto") : t("menu.openSftp"),
      icon: <IconSftp />,
      onSelect: () => a.onOpenSftp(host, null),
    },
  ];
  if (host.endpoints.length > 1) {
    items.push({ kind: "heading", label: t("menu.sftpVia") });
    for (const e of host.endpoints) {
      items.push({ label: endpointText(e), onSelect: () => a.onOpenSftp(host, e.id) });
    }
  }
  return items;
}

/** Una entrada por endpoint; cada una copia su dirección (sin puerto). */
export function copyAddressMenuItems(host: Host, onCopy: (address: string) => void): MenuItem[] {
  return [
    { kind: "heading", label: t("menu.copyAddress") },
    ...host.endpoints.map((e) => ({
      label: endpointText(e),
      icon: <IconCopy />,
      onSelect: () => onCopy(e.address),
    })),
  ];
}

export function hostMenuItems(host: Host, a: HostActions): MenuItem[] {
  const split = a.onOpenHostInSplit;
  const edit = a.onEditHost;
  const remove = a.onDeleteHost;
  const duplicate = a.onDuplicateHost;
  const publish =
    a.onPublishHost && a.publishTeams?.some((team) => team.id !== host.team_id)
      ? a.onPublishHost
      : undefined;
  return [
    ...connectMenuItems(host, a),
    ...(split
      ? [
          {
            label: t("menu.openInSplit"),
            icon: <IconSplitRight />,
            onSelect: () => split(host),
          },
        ]
      : []),
    { label: t("menu.openSftp"), icon: <IconSftp />, onSelect: () => a.onOpenSftp(host, null) },
    ...(edit || remove || duplicate || publish ? [{ kind: "separator" } as const] : []),
    ...(edit ? [{ label: t("menu.edit"), icon: <IconEdit />, onSelect: () => edit(host) }] : []),
    ...(duplicate
      ? [{ label: t("menu.duplicate"), icon: <IconCopy />, onSelect: () => duplicate(host) }]
      : []),
    ...(publish
      ? [{ label: t("menu.publish"), icon: <IconUsers />, onSelect: () => publish(host) }]
      : []),
    ...(remove
      ? [{ label: t("common.deleteEllipsis"), icon: <IconTrash />, danger: true, onSelect: () => remove(host) }]
      : []),
  ];
}
