import { useCallback, useEffect, useRef, type CSSProperties } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { backend, base64ToBytes, type Id, type SessionEvent } from "../ipc";
import { IconClose, IconSftp, IconSplitDown, IconSplitRight } from "../icons";
import type { SplitDir } from "../layout";
import { SHORTCUT_LABEL } from "../shortcuts";
import { registerPane, type PaneSnapshot } from "../tabTransfer";
import { useSession, type TabState } from "../useSession";
import { ClosedBar, SessionOverlay } from "./SessionChrome";

export type { TabState };

type Props = {
  paneId: string;
  /** El panel viene de otra ventana: continúa su sesión y recupera su pantalla. */
  adopt?: PaneSnapshot;
  hostId: Id;
  endpointId: Id | null;
  hostName: string;
  /** La pestaña que contiene el panel está a la vista. */
  visible: boolean;
  /** Es el panel con el foco dentro de su pestaña. */
  focused: boolean;
  /** Hay más paneles en la pestaña (se marca cuál tiene el foco). */
  multi: boolean;
  /** Posición dentro de la pestaña (porcentajes). */
  style: CSSProperties;
  onFocus: () => void;
  onSplit: (dir: SplitDir) => void;
  /** Abre un panel SFTP del mismo host; recibe la etiqueta del endpoint en uso. */
  onOpenSftp: (endpointLabel: string | null) => void;
  onClose: () => void;
  onStateChange: (state: TabState) => void;
  /** La sesión llegó a `connected` (el llavero puede haber cambiado). */
  onConnected: () => void;
};

const THEME = {
  background: "#101217",
  foreground: "#dfe3ea",
  cursor: "#4fd1a5",
  cursorAccent: "#101217",
  selectionBackground: "#2f5d52",
  black: "#1b1e26",
  red: "#f0717a",
  green: "#6fd49b",
  yellow: "#e6c170",
  blue: "#6ea8f2",
  magenta: "#c58af0",
  cyan: "#5fcfd6",
  white: "#cfd4de",
  brightBlack: "#5d6577",
  brightRed: "#ff8f97",
  brightGreen: "#8ee6b4",
  brightYellow: "#f3d68f",
  brightBlue: "#93c0ff",
  brightMagenta: "#d9a8ff",
  brightCyan: "#85e2e8",
  brightWhite: "#f4f6fa",
};

const ignore = () => {};

export function TerminalPane({
  paneId,
  adopt,
  hostId,
  endpointId,
  hostName,
  visible,
  focused,
  multi,
  style,
  onFocus,
  onSplit,
  onOpenSftp,
  onClose,
  onStateChange,
  onConnected,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const serializeRef = useRef<SerializeAddon | null>(null);
  /** Solo cuenta la instantánea del montaje. */
  const adoptRef = useRef(adopt);
  /** Se está volcando la pantalla heredada: no cambiar el tamaño hasta que termine. */
  const restoringRef = useRef(false);
  const hasFocus = visible && focused;
  const hasFocusRef = useRef(hasFocus);
  hasFocusRef.current = hasFocus;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  const session = useSession({
    hostId,
    endpointId,
    kind: "terminal",
    adopt: adoptRef.current?.session ?? undefined,
    size: () => ({ cols: termRef.current?.cols ?? 80, rows: termRef.current?.rows ?? 24 }),
    onStateChange,
    onEvent: (ev: SessionEvent) => {
      if (ev.type === "status" && ev.stage === "connected") {
        onConnectedRef.current();
        if (hasFocusRef.current) termRef.current?.focus();
      } else if (ev.type === "data") {
        termRef.current?.write(base64ToBytes(ev.data));
      }
    },
  });
  const { sessionRef, status, closed, hostKey, secret, connected, tabState } = session;

  const fit = useCallback(() => {
    const el = containerRef.current;
    if (!el || el.clientWidth === 0 || el.clientHeight === 0) return; // pestaña oculta
    if (restoringRef.current) return;
    try {
      fitRef.current?.fit();
    } catch {
      /* el terminal aún no tiene dimensiones */
    }
  }, []);

  // Terminal: se crea una vez y vive mientras exista la pestaña.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    // Una pantalla heredada se vuelca con el tamaño que tenía; después se ajusta al panel.
    const inherited = adoptRef.current?.session ? adoptRef.current.terminal : undefined;
    const term = new Terminal({
      ...(inherited ? { cols: inherited.cols, rows: inherited.rows } : null),
      cursorBlink: true,
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      lineHeight: 1.2,
      scrollback: 10000,
      theme: THEME,
      allowProposedApi: false,
    });
    const fitAddon = new FitAddon();
    const serializeAddon = new SerializeAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(serializeAddon);
    term.open(container);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch {
      // Sin WebGL: xterm sigue con su renderizador DOM.
    }
    termRef.current = term;
    fitRef.current = fitAddon;
    serializeRef.current = serializeAddon;
    if (inherited) {
      restoringRef.current = true;
      term.write(inherited.screen, () => {
        if (termRef.current !== term) return;
        restoringRef.current = false;
        fit();
      });
    } else {
      fit();
    }

    const dataSub = term.onData((data) => {
      sessionRef.current?.then((id) => backend.sessionWrite(id, data)).catch(ignore);
    });

    let resizeTimer: number | undefined;
    const resizeSub = term.onResize(({ cols, rows }) => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        sessionRef.current?.then((id) => backend.sessionResize(id, cols, rows)).catch(ignore);
      }, 120);
    });

    let fitFrame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(fitFrame);
      fitFrame = requestAnimationFrame(fit);
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      cancelAnimationFrame(fitFrame);
      window.clearTimeout(resizeTimer);
      dataSub.dispose();
      resizeSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      serializeRef.current = null;
      restoringRef.current = false;
    };
  }, [fit]);

  // Para mover la pestaña a otra ventana: se suelta la sesión y se entrega la pantalla.
  const { detach } = session;
  useEffect(
    () =>
      registerPane(paneId, async () => {
        const snapshot = await detach();
        const term = termRef.current;
        const serializer = serializeRef.current;
        if (!snapshot || !term || !serializer) return { session: snapshot };
        // Lo último que llegó puede estar aún en la cola de escritura de xterm.
        await Promise.race([
          new Promise<void>((resolve) => term.write("", resolve)),
          new Promise<void>((resolve) => window.setTimeout(resolve, 1000)),
        ]);
        return {
          session: snapshot,
          terminal: { cols: term.cols, rows: term.rows, screen: serializer.serialize() },
        };
      }),
    [paneId, detach],
  );

  // Al volver a mostrarse la pestaña: reajustar (estaba oculta).
  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(fit);
    return () => cancelAnimationFrame(frame);
  }, [visible, fit]);

  // El panel con el foco devuelve el teclado a su terminal.
  const promptOpen = Boolean(hostKey || secret);
  useEffect(() => {
    if (!hasFocus || promptOpen || closed) return;
    const frame = requestAnimationFrame(() => {
      if (document.querySelector(".modal-backdrop--window")) return; // hay un diálogo encima
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [hasFocus, promptOpen, closed]);

  const reconnect = () => {
    termRef.current?.write("\r\n\x1b[2m── reconectando ──\x1b[0m\r\n");
    session.reconnect();
  };

  return (
    <section
      className={`terminal-pane${multi && focused ? " is-focused" : ""}`}
      style={style}
      aria-label={`Terminal de ${hostName}`}
      onMouseDownCapture={onFocus}
      onFocusCapture={onFocus}
    >
      <header className="pane-head">
        <span className={`dot dot--${tabState}`} aria-hidden="true" />
        <span className="pane-head__title">{hostName}</span>
        {connected && (
          <button
            className="icon-btn"
            title="Abrir SFTP de este host en un panel al lado"
            aria-label={`Abrir SFTP de ${hostName}`}
            onClick={() => onOpenSftp(status?.label ?? null)}
          >
            <IconSftp size={14} />
          </button>
        )}
        <button
          className="icon-btn"
          title={`Poner a la derecha, en pantalla dividida (${SHORTCUT_LABEL.splitRight})`}
          aria-label={`Dividir a la derecha el panel de ${hostName}`}
          onClick={() => onSplit("row")}
        >
          <IconSplitRight size={14} />
        </button>
        <button
          className="icon-btn"
          title={`Poner abajo, en pantalla dividida (${SHORTCUT_LABEL.splitDown})`}
          aria-label={`Dividir abajo el panel de ${hostName}`}
          onClick={() => onSplit("column")}
        >
          <IconSplitDown size={14} />
        </button>
        <button
          className="icon-btn"
          title={`Cerrar pestaña (${SHORTCUT_LABEL.closeTab})`}
          aria-label={`Cerrar la pestaña de ${hostName}`}
          onClick={onClose}
        >
          <IconClose size={12} />
        </button>
      </header>
      <div className="terminal-pane__screen">
        <div ref={containerRef} className="terminal-pane__xterm" />

        <SessionOverlay
          hostName={hostName}
          visible={visible}
          focused={focused}
          connected={connected}
          closed={closed}
          status={status}
          hostKey={hostKey}
          secret={secret}
          onCancel={session.cancel}
          onAnswerHostKey={session.answerHostKey}
          onAnswerSecret={session.answerSecret}
        />
      </div>

      {closed && <ClosedBar closed={closed} autoFocus={hasFocus} onReconnect={reconnect} />}
    </section>
  );
}
