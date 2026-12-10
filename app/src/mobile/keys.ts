// Lo que envía cada tecla de la barra del teléfono (secuencias de xterm).

export type Mods = { ctrl: boolean; alt: boolean };

export type SpecialKey =
  | "esc"
  | "tab"
  | "up"
  | "down"
  | "left"
  | "right"
  | "home"
  | "end"
  | "pgup"
  | "pgdn"
  | "del"
  | "ins"
  | "f1"
  | "f2"
  | "f3"
  | "f4"
  | "f5"
  | "f6"
  | "f7"
  | "f8"
  | "f9"
  | "f10"
  | "f11"
  | "f12";

/** Teclas que acaban en letra: `ESC [ letra`, o `ESC O letra` sin modificadores. */
const LETTER: Partial<Record<SpecialKey, { letter: string; ss3: "always" | "app" | "never" }>> = {
  up: { letter: "A", ss3: "app" },
  down: { letter: "B", ss3: "app" },
  right: { letter: "C", ss3: "app" },
  left: { letter: "D", ss3: "app" },
  home: { letter: "H", ss3: "app" },
  end: { letter: "F", ss3: "app" },
  f1: { letter: "P", ss3: "always" },
  f2: { letter: "Q", ss3: "always" },
  f3: { letter: "R", ss3: "always" },
  f4: { letter: "S", ss3: "always" },
};

/** Teclas con número: `ESC [ número ~`. */
const NUMBER: Partial<Record<SpecialKey, number>> = {
  ins: 2,
  del: 3,
  pgup: 5,
  pgdn: 6,
  f5: 15,
  f6: 17,
  f7: 18,
  f8: 19,
  f9: 20,
  f10: 21,
  f11: 23,
  f12: 24,
};

/** Parámetro de modificadores de xterm: 1 + Alt (2) + Ctrl (4). */
const modifierCode = (mods: Mods) => 1 + (mods.alt ? 2 : 0) + (mods.ctrl ? 4 : 0);

/**
 * Secuencia de una tecla especial. `appCursor`: el programa remoto pidió el modo de
 * cursor de aplicación (vim, less…), que cambia las flechas sin modificadores.
 */
export function specialSequence(key: SpecialKey, mods: Mods, appCursor: boolean): string {
  if (key === "esc") return mods.alt ? "\x1b\x1b" : "\x1b";
  if (key === "tab") return mods.alt ? "\x1b\t" : "\t";
  const code = modifierCode(mods);
  const lettered = LETTER[key];
  if (lettered) {
    if (code > 1) return `\x1b[1;${code}${lettered.letter}`;
    const ss3 = lettered.ss3 === "always" || (lettered.ss3 === "app" && appCursor);
    return `${ss3 ? "\x1bO" : "\x1b["}${lettered.letter}`;
  }
  const number = NUMBER[key]!;
  return code > 1 ? `\x1b[${number};${code}~` : `\x1b[${number}~`;
}

/** Ctrl + carácter: Ctrl+C = 0x03, Ctrl+[ = Esc, Ctrl+? = Supr… Sin equivalente, el carácter tal cual. */
export function ctrlChar(ch: string): string {
  if (ch === " ") return "\x00";
  if (ch === "?") return "\x7f";
  const code = ch.toUpperCase().charCodeAt(0);
  return code >= 64 && code <= 95 ? String.fromCharCode(code - 64) : ch;
}

/** Texto escrito con Ctrl o Alt armados en la barra. Solo afecta a un carácter suelto. */
export function textWithMods(text: string, mods: Mods): string {
  if ((!mods.ctrl && !mods.alt) || [...text].length !== 1) return text;
  const base = mods.ctrl ? ctrlChar(text) : text;
  return mods.alt ? `\x1b${base}` : base;
}
