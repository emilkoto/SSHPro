import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { backend, base64ToBytes, type Id, type SessionEvent } from "../ipc";
import { copyText, readClipboardText } from "../clipboard";
import { t } from "../i18n";
import { IconClose, IconCopy, IconSftp, IconSplitDown, IconSplitRight } from "../icons";
import type { SplitDir } from "../layout";
import { isMac, matchTerminalKey, SHORTCUT_LABEL } from "../shortcuts";
import { useSession, type TabState } from "../useSession";
import { ContextMenu, type MenuState } from "./ContextMenu";
import { ClosedBar, paneHeadProps, SessionOverlay } from "./SessionChrome";

export type { TabState };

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
  /** Abre un panel SFTP del mismo host; recibe la etiqueta del endpoint en uso. */
  onOpenSftp: (endpointLabel: string | null) => void;
  onClose: () => void;
  /** Puntero pulsado en la cabecera: el panel se puede arrastrar desde ella. */
  onHeadPointerDown: (e: PointerEvent) => void;
  /** Menú contextual de la cabecera (mover el panel). */
  onHeadMenu: (e: MouseEvent) => void;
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

/** Margen para que llegue el evento `paste` nativo antes de recurrir al portapapeles por API. */
const NATIVE_PASTE_MS = 150;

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
  onOpenSftp,
  onClose,
  onHeadPointerDown,
  onHeadMenu,
  onStateChange,
  onConnected,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const hasFocus = visible && focused;
  const hasFocusRef = useRef(hasFocus);
  hasFocusRef.current = hasFocus;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [clipboardError, setClipboardError] = useState<string | null>(null);

  useEffect(() => {
    if (!clipboardError) return;
    const timer = window.setTimeout(() => setClipboardError(null), 5000);
    return () => window.clearTimeout(timer);
  }, [clipboardError]);

  /** Copia la selección del terminal. `clear`: la quita después (Ctrl+C en Windows/Linux). */
  const copySelection = useCallback((clear = false) => {
    const term = termRef.current;
    const text = term?.getSelection() ?? "";
    if (!term || !text) return;
    void copyText(text).then((ok) => {
      if (!ok) setClipboardError(t("terminal.copyFailed"));
    });
    if (clear) term.clearSelection();
  }, []);

  /** Pegado por API (menú contextual, o atajo sin pegado nativo). `term.paste` respeta el modo entre corchetes. */
  const pasteFromClipboard = useCallback(async (quiet = false) => {
    const text = await readClipboardText();
    const term = termRef.current;
    if (!term) return;
    if (text === null) {
      if (!quiet) {
        setClipboardError(t("terminal.pasteFailed", { shortcut: SHORTCUT_LABEL.paste }));
      }
    } else if (text) {
      term.paste(text);
    }
    term.focus();
  }, []);

  const session = useSession({
    hostId,
    endpointId,
    kind: "terminal",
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
      // El clic derecho abre el menú de copiar/pegar: no debe cambiar la selección.
      rightClickSelectsWord: false,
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

    // Copiar, pegar e interrumpir (tabla completa en shortcuts.ts).
    // Devolver false = xterm no procesa la tecla (no envía nada al shell).
    let lastNativePaste = 0;
    let pasteTimer: number | undefined;
    const onNativePaste = () => {
      lastNativePaste = performance.now();
      window.clearTimeout(pasteTimer);
    };
    container.addEventListener("paste", onNativePaste, true);
    term.attachCustomKeyEventHandler((e) => {
      const action = matchTerminalKey(e, term.hasSelection());
      if (!action) return true; // p. ej. Ctrl+C sin selección: xterm envía ^C
      if (e.type !== "keydown") return false;
      if (action === "paste") {
        // Sin preventDefault: el webview pega en el campo oculto de xterm y este recibe
        // el evento `paste`. Solo si ese evento no llega (un webview sin ese atajo, p. ej.
        // Shift+Insert) se lee el portapapeles por API. En macOS ⌘V siempre es nativo.
        if (!isMac && !e.repeat) {
          const pressed = performance.now();
          window.clearTimeout(pasteTimer);
          pasteTimer = window.setTimeout(() => {
            if (lastNativePaste < pressed) void pasteFromClipboard(true);
          }, NATIVE_PASTE_MS);
        }
        return false;
      }
      e.preventDefault();
      if (action === "copy") {
        // ⌘C sin selección no hace nada (ni envía ^C: eso es Ctrl+C).
        if (!e.repeat) copySelection(!isMac && !e.shiftKey && e.key !== "Insert");
      } else if (action === "selectAll") {
        term.selectAll();
      } else {
        term.clear();
      }
      return false;
    });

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
      window.clearTimeout(pasteTimer);
      container.removeEventListener("paste", onNativePaste, true);
      dataSub.dispose();
      resizeSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [fit, copySelection, pasteFromClipboard]);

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

  const openMenu = (e: MouseEvent) => {
    const term = termRef.current;
    if (!term) return;
    // Con el ratón capturado por la aplicación remota (tmux, vim…) el clic derecho es suyo;
    // con Mayús se abre el menú igualmente.
    if (term.modes.mouseTrackingMode !== "none" && !e.shiftKey) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          label: t("common.copy"),
          icon: <IconCopy />,
          hint: SHORTCUT_LABEL.copy,
          disabled: !term.hasSelection(),
          onSelect: () => {
            copySelection();
            term.focus();
          },
        },
        {
          label: t("terminal.paste"),
          hint: SHORTCUT_LABEL.paste,
          disabled: !connected,
          onSelect: () => void pasteFromClipboard(),
        },
        { kind: "separator" },
        {
          label: t("terminal.selectAll"),
          hint: SHORTCUT_LABEL.selectAll,
          onSelect: () => {
            term.selectAll();
            term.focus();
          },
        },
        {
          label: t("terminal.clear"),
          hint: SHORTCUT_LABEL.clear || undefined,
          onSelect: () => {
            term.clear();
            term.focus();
          },
        },
      ],
    });
  };

  const reconnect = () => {
    termRef.current?.write(`\r\n\x1b[2m${t("terminal.reconnecting")}\x1b[0m\r\n`);
    session.reconnect();
  };

  return (
    <section
      className={`terminal-pane${multi && focused ? " is-focused" : ""}`}
      style={style}
      aria-label={t("terminal.aria", { host: hostName })}
      onMouseDownCapture={onFocus}
      onFocusCapture={onFocus}
    >
      <header className="pane-head" {...paneHeadProps(onHeadPointerDown, onHeadMenu)}>
        <span className={`dot dot--${tabState}`} aria-hidden="true" />
        <span className="pane-head__title" title={t("dock.dragPane")}>
          {hostName}
        </span>
        {connected && (
          <button
            className="icon-btn"
            title={t("terminal.openSftp")}
            aria-label={t("terminal.openSftpAria", { host: hostName })}
            onClick={() => onOpenSftp(status?.label ?? null)}
          >
            <IconSftp size={14} />
          </button>
        )}
        <button
          className="icon-btn"
          title={t("split.right", { shortcut: SHORTCUT_LABEL.splitRight })}
          aria-label={t("split.rightAria", { host: hostName })}
          onClick={() => onSplit("row")}
        >
          <IconSplitRight size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("split.down", { shortcut: SHORTCUT_LABEL.splitDown })}
          aria-label={t("split.downAria", { host: hostName })}
          onClick={() => onSplit("column")}
        >
          <IconSplitDown size={14} />
        </button>
        <button
          className="icon-btn"
          title={t("split.close", { shortcut: SHORTCUT_LABEL.close })}
          aria-label={t("split.closeAria", { host: hostName })}
          onClick={onClose}
        >
          <IconClose size={12} />
        </button>
      </header>
      <div className="terminal-pane__screen">
        <div ref={containerRef} className="terminal-pane__xterm" onContextMenu={openMenu} />
        {clipboardError && (
          <p className="terminal-pane__notice" role="alert">
            {clipboardError}
          </p>
        )}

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

      {menu && (
        <ContextMenu
          menu={menu}
          onClose={() => {
            setMenu(null);
            // Escape o clic fuera: el teclado vuelve al terminal.
            requestAnimationFrame(() => {
              if (!document.activeElement || document.activeElement === document.body) {
                termRef.current?.focus();
              }
            });
          }}
        />
      )}
      {closed && <ClosedBar closed={closed} autoFocus={hasFocus} onReconnect={reconnect} />}
    </section>
  );
}
