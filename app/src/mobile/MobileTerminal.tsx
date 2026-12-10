// Terminal a pantalla completa del teléfono: una sesión, sin divisiones, con la barra
// de teclas. Comparte el ciclo de vida de la sesión (`useSession`) con el escritorio.
import { useCallback, useEffect, useRef, useState } from "react";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { backend, base64ToBytes, type Id, type SessionEvent } from "../ipc";
import { copyText, readClipboardText } from "../clipboard";
import { ClosedBar, SessionOverlay } from "../components/SessionChrome";
import { t } from "../i18n";
import { FONT_SIZE, fontStack, updateSettings, useSettings, type Settings } from "../settings";
import { terminalTheme } from "../terminalThemes";
import { useSession, type TabState } from "../useSession";
import { isAndroid } from "../platform";
import { attachAndroidInput } from "./androidInput";
import { KeyBar, type BarMods, type ModState } from "./KeyBar";
import { ctrlChar, specialSequence, textWithMods, type SpecialKey } from "./keys";

type Props = {
  hostId: Id;
  endpointId: Id | null;
  hostName: string;
  /** Es la sesión que está en pantalla. */
  visible: boolean;
  onStateChange: (state: TabState) => void;
  onConnected: () => void;
};

const terminalOptions = (s: Settings) => ({
  theme: terminalTheme(s.terminalTheme).colors,
  fontFamily: fontStack(s.terminalFont),
  fontSize: s.fontSize,
  cursorStyle: s.cursorStyle,
  cursorBlink: s.cursorBlink,
  scrollback: s.scrollback,
});

const ignore = () => {};
const NO_MODS: BarMods = { ctrl: "off", alt: "off" };
const nextMod = (state: ModState): ModState =>
  state === "off" ? "once" : state === "once" ? "lock" : "off";

/** Pulsación larga sobre el terminal: abre el menú de copiar y pegar. */
const LONG_PRESS_MS = 550;
const LONG_PRESS_SLOP = 10;
/**
 * Tras volver a la app, una sesión que se cae en este margen se reconecta sola: el
 * sistema cortó la conexión mientras la app estaba en segundo plano.
 */
const RESUME_GRACE_MS = 20_000;

/** Texto del historial y la pantalla, sin las líneas vacías del final. */
function bufferText(term: Terminal): string {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let i = 0; i < buffer.length; i++) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

export function MobileTerminal({ hostId, endpointId, hostName, visible, onStateChange, onConnected }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const settings = useSettings();
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  const [mods, setMods] = useState<BarMods>(NO_MODS);
  const modsRef = useRef(mods);
  modsRef.current = mods;
  const [menu, setMenu] = useState(false);
  /** Texto del terminal abierto para seleccionarlo con los controles del sistema. */
  const [selecting, setSelecting] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const session = useSession({
    hostId,
    endpointId,
    kind: "terminal",
    size: () => ({ cols: termRef.current?.cols ?? 80, rows: termRef.current?.rows ?? 24 }),
    onStateChange,
    onEvent: (ev: SessionEvent) => {
      if (ev.type === "status" && ev.stage === "connected") {
        onConnectedRef.current();
      } else if (ev.type === "data") {
        termRef.current?.write(base64ToBytes(ev.data));
      }
    },
  });
  const { sessionRef, status, closed, hostKey, secret, connected } = session;

  /** Android: cierra la palabra que el teclado tenga a medias. */
  const resetInputRef = useRef<(() => void) | null>(null);

  const send = useCallback(
    (data: string) => {
      sessionRef.current?.then((id) => backend.sessionWrite(id, data)).catch(ignore);
    },
    [sessionRef],
  );

  /** Modificadores armados, y los de un solo uso quedan gastados. */
  const takeMods = useCallback(() => {
    const current = modsRef.current;
    const used = { ctrl: current.ctrl !== "off", alt: current.alt !== "off" };
    if (current.ctrl === "once" || current.alt === "once") {
      const next: BarMods = {
        ctrl: current.ctrl === "once" ? "off" : current.ctrl,
        alt: current.alt === "once" ? "off" : current.alt,
      };
      modsRef.current = next;
      setMods(next);
    }
    return used;
  }, []);

  const fit = useCallback(() => {
    const el = containerRef.current;
    if (!el || el.clientWidth === 0 || el.clientHeight === 0) return; // sesión oculta
    try {
      fitRef.current?.fit();
    } catch {
      /* el terminal aún no tiene dimensiones */
    }
  }, []);

  // Terminal: se crea una vez y vive mientras exista la sesión.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const term = new Terminal({
      ...terminalOptions(settingsRef.current),
      lineHeight: 1.15,
      allowProposedApi: false,
      // Con el teclado en pantalla quedan pocas filas: que no se pierda nada al encoger.
      scrollOnUserInput: true,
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
    // El teclado del teléfono no debe corregir ni poner mayúsculas.
    const input = term.textarea;
    if (input) {
      input.setAttribute("autocorrect", "off");
      input.setAttribute("autocapitalize", "none");
      input.setAttribute("autocomplete", "off");
      input.setAttribute("spellcheck", "false");
    }
    termRef.current = term;
    fitRef.current = fitAddon;
    fit();
    const androidInput = isAndroid ? attachAndroidInput(term) : null;
    resetInputRef.current = androidInput?.reset ?? null;

    const dataSub = term.onData((data) => {
      const { ctrl, alt } = modsRef.current;
      if (ctrl === "off" && alt === "off") {
        send(data);
        return;
      }
      // Secuencias (flechas de un teclado físico, pegado…) pasan tal cual sin gastar nada.
      if ([...data].length !== 1) {
        send(data);
        return;
      }
      send(textWithMods(data, takeMods()));
      // Ctrl+C no es una letra más de la palabra que el teclado llevaba a medias.
      window.setTimeout(() => resetInputRef.current?.(), 0);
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
      fitFrame = requestAnimationFrame(() => {
        fit();
        // Al salir el teclado, lo que se estaba escribiendo sigue a la vista.
        term.scrollToBottom();
      });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      cancelAnimationFrame(fitFrame);
      window.clearTimeout(resizeTimer);
      androidInput?.detach();
      resetInputRef.current = null;
      dataSub.dispose();
      resizeSub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [fit, send, takeMods, sessionRef]);

  // Los ajustes se aplican al momento, también a los terminales ya abiertos.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    Object.assign(term.options, terminalOptions(settings));
    const frame = requestAnimationFrame(fit);
    return () => cancelAnimationFrame(frame);
  }, [settings, fit]);

  useEffect(() => {
    if (!visible) return;
    const frame = requestAnimationFrame(fit);
    return () => cancelAnimationFrame(frame);
  }, [visible, fit]);

  // Gestos sobre la pantalla: pellizco (tamaño de letra) y pulsación larga (menú).
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    let pinch: { distance: number; size: number } | null = null;
    let press: { timer: number; x: number; y: number } | null = null;

    const distance = (e: TouchEvent) =>
      Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY,
      );
    const cancelPress = () => {
      if (press) window.clearTimeout(press.timer);
      press = null;
    };

    const onStart = (e: TouchEvent) => {
      cancelPress();
      if (e.touches.length === 2) {
        pinch = { distance: distance(e), size: termRef.current?.options.fontSize ?? 13 };
        return;
      }
      if (e.touches.length !== 1) return;
      const { clientX: x, clientY: y } = e.touches[0];
      press = {
        x,
        y,
        timer: window.setTimeout(() => {
          press = null;
          setMenu(true);
        }, LONG_PRESS_MS),
      };
    };
    const onMove = (e: TouchEvent) => {
      if (pinch && e.touches.length === 2) {
        e.preventDefault();
        e.stopPropagation();
        const term = termRef.current;
        if (!term || pinch.distance === 0) return;
        const size = Math.round(
          Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, (pinch.size * distance(e)) / pinch.distance)),
        );
        if (size !== term.options.fontSize) {
          term.options.fontSize = size;
          fit();
        }
        return;
      }
      if (press && e.touches.length === 1) {
        const { clientX: x, clientY: y } = e.touches[0];
        if (Math.hypot(x - press.x, y - press.y) > LONG_PRESS_SLOP) cancelPress();
      }
    };
    const onEnd = () => {
      cancelPress();
      if (pinch) {
        pinch = null;
        const size = termRef.current?.options.fontSize;
        if (size && size !== settingsRef.current.fontSize) updateSettings({ fontSize: size });
      }
    };

    // En captura: el pellizco no debe llegar a xterm como desplazamiento.
    el.addEventListener("touchstart", onStart, { capture: true, passive: true });
    el.addEventListener("touchmove", onMove, { capture: true, passive: false });
    el.addEventListener("touchend", onEnd, { capture: true });
    el.addEventListener("touchcancel", onEnd, { capture: true });
    return () => {
      cancelPress();
      el.removeEventListener("touchstart", onStart, { capture: true });
      el.removeEventListener("touchmove", onMove, { capture: true });
      el.removeEventListener("touchend", onEnd, { capture: true });
      el.removeEventListener("touchcancel", onEnd, { capture: true });
    };
  }, [fit]);

  // Segundo plano: el sistema corta las conexiones de una app suspendida. Al volver,
  // la sesión que se haya caído por eso se reconecta sola (una vez por regreso).
  const resumedAtRef = useRef(0);
  const autoRetryRef = useRef(false);
  const { reconnect: sessionReconnect } = session;
  const reconnect = useCallback(() => {
    termRef.current?.write(`\r\n\x1b[2m${t("terminal.reconnecting")}\x1b[0m\r\n`);
    sessionReconnect();
  }, [sessionReconnect]);
  const closedRef = useRef(closed);
  closedRef.current = closed;

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      resumedAtRef.current = Date.now();
      autoRetryRef.current = true;
      // Ya estaba caída al volver (y no porque el usuario saliera del shell).
      if (closedRef.current?.reason) {
        autoRetryRef.current = false;
        reconnect();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [reconnect]);

  useEffect(() => {
    if (!closed?.reason || !autoRetryRef.current) return;
    if (Date.now() - resumedAtRef.current > RESUME_GRACE_MS) return;
    autoRetryRef.current = false;
    reconnect();
  }, [closed, reconnect]);

  // ── Barra de teclas ───────────────────────────────────

  const onSpecial = (key: SpecialKey) => {
    const term = termRef.current;
    resetInputRef.current?.();
    send(specialSequence(key, takeMods(), term?.modes.applicationCursorKeysMode ?? false));
    term?.scrollToBottom();
  };

  const onText = (text: string) => {
    send(textWithMods(text, takeMods()));
    termRef.current?.scrollToBottom();
  };

  const onCtrl = (letter: string) => {
    resetInputRef.current?.();
    send(ctrlChar(letter));
    termRef.current?.scrollToBottom();
  };

  const paste = async () => {
    const text = await readClipboardText();
    if (text === null) setNotice(t("mobile.pasteFailed"));
    else if (text) termRef.current?.paste(text);
  };

  const toggleKeyboard = () => {
    const term = termRef.current;
    if (!term) return;
    if (term.textarea && document.activeElement === term.textarea) term.blur();
    else term.focus();
  };

  const copyAll = (text: string) =>
    void copyText(text).then((ok) => setNotice(ok ? t("mobile.copied") : t("terminal.copyFailed")));

  const promptOpen = Boolean(hostKey || secret);

  return (
    <section className="m-term" hidden={!visible} aria-label={t("terminal.aria", { host: hostName })}>
      <div
        className="m-term__screen"
        style={{ background: terminalTheme(settings.terminalTheme).colors.background }}
      >
        <div
          ref={containerRef}
          className="m-term__xterm"
          onClick={() => {
            if (!promptOpen && !closed) termRef.current?.focus();
          }}
          onContextMenu={(e) => e.preventDefault()}
        />
        {notice && (
          <p className="m-term__notice" role="status">
            {notice}
          </p>
        )}
        <SessionOverlay
          hostName={hostName}
          visible={visible}
          focused={visible}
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

      {closed && <ClosedBar closed={closed} autoFocus={false} onReconnect={reconnect} />}
      <KeyBar
        mods={mods}
        onToggleMod={(mod) => setMods((prev) => ({ ...prev, [mod]: nextMod(prev[mod]) }))}
        onSpecial={onSpecial}
        onText={onText}
        onCtrl={onCtrl}
        onPaste={() => void paste()}
        onToggleKeyboard={toggleKeyboard}
      />

      {menu && (
        <div className="m-sheet-backdrop" onClick={() => setMenu(false)}>
          <div className="m-sheet" role="menu" onClick={(e) => e.stopPropagation()}>
            <button
              className="m-sheet__item"
              role="menuitem"
              disabled={!connected}
              onClick={() => {
                setMenu(false);
                void paste();
              }}
            >
              {t("terminal.paste")}
            </button>
            <button
              className="m-sheet__item"
              role="menuitem"
              onClick={() => {
                setMenu(false);
                const term = termRef.current;
                if (term) setSelecting(bufferText(term));
              }}
            >
              {t("mobile.selectText")}
            </button>
            <button
              className="m-sheet__item"
              role="menuitem"
              onClick={() => {
                setMenu(false);
                const term = termRef.current;
                if (term) copyAll(bufferText(term));
              }}
            >
              {t("mobile.copyAll")}
            </button>
            <button
              className="m-sheet__item"
              role="menuitem"
              onClick={() => {
                setMenu(false);
                termRef.current?.clear();
              }}
            >
              {t("terminal.clear")}
            </button>
            <button className="m-sheet__item m-sheet__item--cancel" onClick={() => setMenu(false)}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      )}

      {selecting !== null && (
        <div className="m-select" role="dialog" aria-label={t("mobile.selectText")}>
          <header className="m-bar">
            <button className="m-bar__btn" onClick={() => setSelecting(null)}>
              {t("common.close")}
            </button>
            <h1 className="m-bar__title">{t("mobile.selectText")}</h1>
            <button className="m-bar__btn m-bar__btn--accent" onClick={() => copyAll(selecting)}>
              {t("mobile.copyAll")}
            </button>
          </header>
          <SelectableText text={selecting} />
        </div>
      )}
    </section>
  );
}

/** El texto empieza por el final, que es lo último que pasó en el terminal. */
function SelectableText({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);
  return (
    <pre ref={ref} className="m-select__text">
      {text}
    </pre>
  );
}
