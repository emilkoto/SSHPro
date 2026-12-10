// Barra de teclas sobre el teclado del teléfono: lo que un teclado táctil no tiene
// (Esc, Tab, Ctrl, Alt, flechas, F1–F12) y combinaciones Ctrl de un toque.
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { t } from "../i18n";
import { IconKeyboard } from "../icons";
import { parseQuickKeys, useSettings } from "../settings";
import type { SpecialKey } from "./keys";

/** off → once (vale para la tecla siguiente) → lock (hasta que se vuelva a tocar). */
export type ModState = "off" | "once" | "lock";
export type BarMods = { ctrl: ModState; alt: ModState };

type Props = {
  mods: BarMods;
  onToggleMod: (mod: keyof BarMods) => void;
  onSpecial: (key: SpecialKey) => void;
  /** Texto como si se hubiera escrito (respeta Ctrl/Alt armados). */
  onText: (text: string) => void;
  /** Combinación Ctrl+letra de un toque; no usa ni gasta los modificadores armados. */
  onCtrl: (letter: string) => void;
  onPaste: () => void;
  onToggleKeyboard: () => void;
};

type Page = "keys" | "ctrl" | "fn";
const PAGES: Page[] = ["keys", "ctrl", "fn"];
const PAGE_LABEL: Record<Page, string> = { keys: "⌥", ctrl: "^", fn: "Fn" };

const SYMBOLS = ["|", "/", "~", "-", "_", "\\", "`", "$", "&", "*", ":", ";", "'", '"', "<", ">", "[", "]", "{", "}"];
const FN_KEYS = ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12"] as const;

/** Espera antes de repetir una tecla mantenida, y ritmo de repetición. */
const REPEAT_DELAY_MS = 380;
const REPEAT_EVERY_MS = 70;

type KeyProps = {
  label: ReactNode;
  aria?: string;
  onPress: () => void;
  /** Mantener pulsado repite (flechas, borrar). */
  repeat?: boolean;
  state?: ModState;
  wide?: boolean;
};

function Key({ label, aria, onPress, repeat, state, wide }: KeyProps) {
  const timers = useRef<{ delay?: number; every?: number; repeated: boolean }>({ repeated: false });
  const pressRef = useRef(onPress);
  pressRef.current = onPress;

  const stop = () => {
    window.clearTimeout(timers.current.delay);
    window.clearInterval(timers.current.every);
  };
  useEffect(() => stop, []);

  const start = (e: PointerEvent) => {
    if (!repeat || (e.pointerType === "mouse" && e.button !== 0)) return;
    stop();
    timers.current.repeated = false;
    timers.current.delay = window.setTimeout(() => {
      timers.current.repeated = true;
      pressRef.current();
      timers.current.every = window.setInterval(() => pressRef.current(), REPEAT_EVERY_MS);
    }, REPEAT_DELAY_MS);
  };

  return (
    <button
      type="button"
      tabIndex={-1}
      className={`keybar__key${wide ? " keybar__key--wide" : ""}${state && state !== "off" ? ` is-${state}` : ""}`}
      aria-label={aria}
      aria-pressed={state ? state !== "off" : undefined}
      // El foco (y con él el teclado) se queda en el terminal.
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onClick={() => {
        // El toque que acabó una repetición ya envió sus teclas.
        if (timers.current.repeated) {
          timers.current.repeated = false;
          return;
        }
        onPress();
      }}
    >
      {label}
    </button>
  );
}

export function KeyBar({ mods, onToggleMod, onSpecial, onText, onCtrl, onPaste, onToggleKeyboard }: Props) {
  const [page, setPage] = useState<Page>("keys");
  const quick = parseQuickKeys(useSettings().quickKeys);
  const rowRef = useRef<HTMLDivElement>(null);

  // Cada página empieza por el principio.
  useEffect(() => {
    rowRef.current?.scrollTo({ left: 0 });
  }, [page]);

  const special = (key: SpecialKey, label: ReactNode, aria: string, repeat = false) => (
    <Key key={key} label={label} aria={aria} repeat={repeat} onPress={() => onSpecial(key)} />
  );
  const arrows = (
    <>
      {special("left", "←", t("keybar.left"), true)}
      {special("down", "↓", t("keybar.down"), true)}
      {special("up", "↑", t("keybar.up"), true)}
      {special("right", "→", t("keybar.right"), true)}
    </>
  );

  return (
    <div className="keybar" role="toolbar" aria-label={t("keybar.aria")}>
      <button
        type="button"
        tabIndex={-1}
        className="keybar__page"
        aria-label={t("keybar.page")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setPage(PAGES[(PAGES.indexOf(page) + 1) % PAGES.length])}
      >
        {PAGE_LABEL[page]}
        <span className="keybar__dots" aria-hidden="true">
          {PAGES.map((p) => (
            <i key={p} className={p === page ? "is-on" : undefined} />
          ))}
        </span>
      </button>

      <div className="keybar__row" ref={rowRef}>
        {page === "keys" && (
          <>
            {special("esc", "Esc", "Escape")}
            {special("tab", "Tab", "Tab")}
            <Key label="Ctrl" state={mods.ctrl} onPress={() => onToggleMod("ctrl")} />
            <Key label="Alt" state={mods.alt} onPress={() => onToggleMod("alt")} />
            {arrows}
            {SYMBOLS.map((symbol) => (
              <Key key={symbol} label={symbol} onPress={() => onText(symbol)} />
            ))}
          </>
        )}
        {page === "ctrl" && (
          <>
            {quick.map((letter) => (
              <Key
                key={letter}
                label={`^${letter}`}
                aria={`Ctrl+${letter}`}
                onPress={() => onCtrl(letter)}
              />
            ))}
            {special("home", t("keybar.home"), t("keybar.home"))}
            {special("end", t("keybar.end"), t("keybar.end"))}
            {special("pgup", t("keybar.pgup"), t("keybar.pgupAria"), true)}
            {special("pgdn", t("keybar.pgdn"), t("keybar.pgdnAria"), true)}
            {special("del", t("keybar.del"), t("keybar.delAria"), true)}
            {special("ins", "Ins", "Insert")}
            <Key label={t("terminal.paste")} wide onPress={onPaste} />
          </>
        )}
        {page === "fn" && (
          <>
            {FN_KEYS.map((key) => special(key, key.toUpperCase(), key.toUpperCase()))}
            <Key label="Ctrl" state={mods.ctrl} onPress={() => onToggleMod("ctrl")} />
            <Key label="Alt" state={mods.alt} onPress={() => onToggleMod("alt")} />
          </>
        )}
      </div>

      <button
        type="button"
        tabIndex={-1}
        className="keybar__page"
        aria-label={t("keybar.keyboard")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onToggleKeyboard}
      >
        <IconKeyboard size={18} />
      </button>
    </div>
  );
}
