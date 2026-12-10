// Piezas comunes a los paneles de sesión (terminal y SFTP): progreso de conexión,
// avisos de huella y de secreto, la barra de sesión cerrada y el agarre de la cabecera.
import type { MouseEvent, PointerEvent } from "react";
import type { HostKeyPromptEvent, SecretPromptEvent, SessionStage } from "../ipc";
import { t } from "../i18n";
import { IconRefresh } from "../icons";
import { stageText, type Closed } from "../useSession";
import { HostKeyDialog, SecretDialog } from "./Prompts";

type OverlayProps = {
  hostName: string;
  /** La pestaña del panel está a la vista. */
  visible: boolean;
  /** El panel tiene el foco dentro de su pestaña. */
  focused: boolean;
  connected: boolean;
  closed: Closed | null;
  status: { stage: SessionStage; label: string | null } | null;
  hostKey: HostKeyPromptEvent | null;
  secret: { prompt: SecretPromptEvent; n: number } | null;
  onCancel: () => void;
  onAnswerHostKey: (accept: boolean) => void;
  onAnswerSecret: (secret: string | null, remember: boolean) => void;
};

/** Va dentro de un contenedor posicionado que ocupa el cuerpo del panel. */
export function SessionOverlay(p: OverlayProps) {
  const promptOpen = Boolean(p.hostKey || p.secret);
  return (
    <>
      {!p.connected && !p.closed && !promptOpen && (
        <div className="terminal-overlay" role="status">
          <div className="terminal-overlay__card">
            <span className="spinner" aria-hidden="true" />
            <div>
              <div className="terminal-overlay__title">{p.hostName}</div>
              <div className="muted">{stageText(p.status?.stage ?? null, p.status?.label ?? null)}</div>
            </div>
            <button className="btn btn--sm" onClick={p.onCancel}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}

      {p.visible && p.hostKey && (
        <HostKeyDialog prompt={p.hostKey} active={p.focused} onAnswer={p.onAnswerHostKey} />
      )}
      {p.visible && p.secret && !p.hostKey && (
        <SecretDialog
          key={p.secret.n}
          active={p.focused}
          prompt={p.secret.prompt}
          hostName={p.hostName}
          onAnswer={p.onAnswerSecret}
        />
      )}
    </>
  );
}

export function ClosedBar({
  closed,
  autoFocus,
  onReconnect,
}: {
  closed: Closed;
  autoFocus: boolean;
  onReconnect: () => void;
}) {
  return (
    <div className={`closed-bar${closed.reason ? " closed-bar--error" : ""}`} role="status">
      <div className="closed-bar__text">
        <strong>{t("session.closed")}</strong>
        <span>
          {closed.reason ??
            (closed.exit_status !== null
              ? t("session.closedExit", { code: closed.exit_status })
              : t("session.closedPlain"))}
        </span>
      </div>
      <button className="btn btn--primary btn--sm" onClick={onReconnect} autoFocus={autoFocus}>
        <IconRefresh /> {t("session.reconnect")}
      </button>
    </div>
  );
}

/**
 * Eventos de la cabecera de un panel (`.pane-head`): se arrastra desde ella (no desde sus
 * botones) para mover el panel, y el clic derecho abre el menú con las mismas acciones.
 */
export function paneHeadProps(
  onPointerDown: (e: PointerEvent) => void,
  onMenu: (e: MouseEvent) => void,
) {
  const onControl = (e: MouseEvent) => (e.target as HTMLElement).closest("button, input") !== null;
  return {
    onPointerDown: (e: PointerEvent) => {
      if (!onControl(e)) onPointerDown(e);
    },
    // Pulsar la cabecera del panel que tiene el teclado no se lo quita.
    onMouseDown: (e: MouseEvent) => {
      const pane = e.currentTarget.parentElement;
      if (!onControl(e) && pane?.contains(document.activeElement)) e.preventDefault();
    },
    onContextMenu: (e: MouseEvent) => {
      e.preventDefault();
      onMenu(e);
    },
  };
}
