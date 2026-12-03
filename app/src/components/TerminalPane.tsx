import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  backend,
  base64ToBytes,
  errorMessage,
  type HostKeyPromptEvent,
  type Id,
  type SecretPromptEvent,
  type SessionEvent,
  type SessionStage,
} from "../ipc";
import { IconClose, IconRefresh, IconSplitDown, IconSplitRight } from "../icons";
import type { SplitDir } from "../layout";
import { SHORTCUT_LABEL } from "../shortcuts";
import { HostKeyDialog, SecretDialog } from "./Prompts";

export type TabState = "connecting" | "attention" | "connected" | "closed";

type Props = {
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
  onClose: () => void;
  onStateChange: (state: TabState) => void;
  /** La sesión llegó a `connected` (el llavero puede haber cambiado). */
  onConnected: () => void;
};

type Closed = { reason: string | null; exit_status: number | null };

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

function stageText(stage: SessionStage | null, label: string | null): string {
  switch (stage) {
    case "probing":
      return "Buscando un endpoint alcanzable…";
    case "connecting":
      return label ? `Conectando por ${label}…` : "Conectando…";
    case "authenticating":
      return "Autenticando…";
    default:
      return "Iniciando sesión…";
  }
}

const ignore = () => {};

export function TerminalPane({
  hostId,
  endpointId,
  hostName,
  visible,
  focused,
  multi,
  style,
  onFocus,
  onSplit,
  onClose,
  onStateChange,
  onConnected,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  /** Sesión viva del intento actual; null si no hay o ya terminó. */
  const sessionRef = useRef<Promise<Id> | null>(null);
  const cancelRef = useRef<() => void>(ignore);
  const hasFocus = visible && focused;
  const hasFocusRef = useRef(hasFocus);
  hasFocusRef.current = hasFocus;

  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<{ stage: SessionStage; label: string | null } | null>(null);
  const [closed, setClosed] = useState<Closed | null>(null);
  const [hostKey, setHostKey] = useState<HostKeyPromptEvent | null>(null);
  const [secret, setSecret] = useState<{ prompt: SecretPromptEvent; n: number } | null>(null);

  const connected = status?.stage === "connected" && !closed;
  const tabState: TabState = closed
    ? "closed"
    : hostKey || secret
      ? "attention"
      : connected
        ? "connected"
        : "connecting";

  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  useEffect(() => onStateChangeRef.current(tabState), [tabState]);

  const fit = useCallback(() => {
    const el = containerRef.current;
    if (!el || el.clientWidth === 0 || el.clientHeight === 0) return; // pestaña oculta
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
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      lineHeight: 1.2,
      scrollback: 10000,
      theme: THEME,
      allowProposedApi: false,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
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
    fit();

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
    };
  }, [fit]);

  // Sesión: una por intento (el primero y cada "Reconectar").
  useEffect(() => {
    let disposed = false; // el efecto se desmontó: ignorar todo
    let ended = false; // la sesión ya no existe en el núcleo
    let promise: Promise<Id> | null = null;

    setStatus(null);
    setClosed(null);
    setHostKey(null);
    setSecret(null);

    const finish = (info: Closed) => {
      if (ended) return;
      ended = true;
      if (sessionRef.current === promise) sessionRef.current = null;
      setHostKey(null);
      setSecret(null);
      setClosed(info);
    };

    const onEvent = (ev: SessionEvent) => {
      if (disposed || ended) return;
      switch (ev.type) {
        case "status":
          setStatus({ stage: ev.stage, label: ev.endpoint_label });
          if (ev.stage === "connected") {
            onConnectedRef.current();
            if (hasFocusRef.current) termRef.current?.focus();
          }
          break;
        case "host_key_prompt":
          setHostKey(ev);
          break;
        case "secret_prompt":
          setSecret((prev) => ({ prompt: ev, n: (prev?.n ?? 0) + 1 }));
          break;
        case "data":
          termRef.current?.write(base64ToBytes(ev.data));
          break;
        case "closed":
          finish({ reason: ev.reason, exit_status: ev.exit_status });
          break;
      }
    };

    // Aplazado un tick: en desarrollo, StrictMode monta y desmonta el efecto
    // dos veces y así no se abre una conexión real de más.
    const timer = window.setTimeout(() => {
      const term = termRef.current;
      promise = backend.sessionOpen(
        { host_id: hostId, endpoint_id: endpointId, cols: term?.cols ?? 80, rows: term?.rows ?? 24 },
        onEvent,
      );
      sessionRef.current = promise;
      promise.catch((e) => {
        if (!disposed) finish({ reason: errorMessage(e), exit_status: null });
      });
    }, 0);

    const closeSession = () => {
      if (promise && !ended) promise.then((id) => backend.sessionClose(id)).catch(ignore);
    };

    cancelRef.current = () => {
      closeSession();
      finish({ reason: "Conexión cancelada.", exit_status: null });
    };

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      closeSession();
      ended = true;
      if (sessionRef.current === promise) sessionRef.current = null;
      cancelRef.current = ignore;
    };
  }, [attempt, hostId, endpointId]);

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

  const answerHostKey = (accept: boolean) => {
    setHostKey(null);
    sessionRef.current?.then((id) => backend.sessionAnswerHostKey(id, accept)).catch(ignore);
  };

  const answerSecret = (value: string | null, remember: boolean) => {
    setSecret(null);
    sessionRef.current
      ?.then((id) => backend.sessionAnswerSecret(id, value, remember))
      .catch(ignore);
  };

  const reconnect = () => {
    termRef.current?.write("\r\n\x1b[2m── reconectando ──\x1b[0m\r\n");
    setAttempt((n) => n + 1);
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
        <button
          className="icon-btn"
          title={`Dividir a la derecha (${SHORTCUT_LABEL.splitRight})`}
          aria-label={`Dividir a la derecha el panel de ${hostName}`}
          onClick={() => onSplit("row")}
        >
          <IconSplitRight size={14} />
        </button>
        <button
          className="icon-btn"
          title={`Dividir abajo (${SHORTCUT_LABEL.splitDown})`}
          aria-label={`Dividir abajo el panel de ${hostName}`}
          onClick={() => onSplit("column")}
        >
          <IconSplitDown size={14} />
        </button>
        <button
          className="icon-btn"
          title={`Cerrar panel (${SHORTCUT_LABEL.close})`}
          aria-label={`Cerrar el panel de ${hostName}`}
          onClick={onClose}
        >
          <IconClose size={12} />
        </button>
      </header>
      <div className="terminal-pane__screen">
        <div ref={containerRef} className="terminal-pane__xterm" />

        {!connected && !closed && !promptOpen && (
          <div className="terminal-overlay" role="status">
            <div className="terminal-overlay__card">
              <span className="spinner" aria-hidden="true" />
              <div>
                <div className="terminal-overlay__title">{hostName}</div>
                <div className="muted">{stageText(status?.stage ?? null, status?.label ?? null)}</div>
              </div>
              <button className="btn btn--sm" onClick={() => cancelRef.current()}>
                Cancelar
              </button>
            </div>
          </div>
        )}

        {visible && hostKey && (
          <HostKeyDialog prompt={hostKey} active={focused} onAnswer={answerHostKey} />
        )}
        {visible && secret && !hostKey && (
          <SecretDialog
            key={secret.n}
            active={focused}
            prompt={secret.prompt}
            hostName={hostName}
            onAnswer={answerSecret}
          />
        )}
      </div>

      {closed && (
        <div className={`closed-bar${closed.reason ? " closed-bar--error" : ""}`} role="status">
          <div className="closed-bar__text">
            <strong>Sesión cerrada</strong>
            <span>
              {closed.reason ??
                (closed.exit_status !== null
                  ? `El servidor terminó la sesión (código de salida ${closed.exit_status}).`
                  : "La conexión ha terminado.")}
            </span>
          </div>
          <button className="btn btn--primary btn--sm" onClick={reconnect} autoFocus={hasFocus}>
            <IconRefresh /> Reconectar
          </button>
        </div>
      )}
    </section>
  );
}
