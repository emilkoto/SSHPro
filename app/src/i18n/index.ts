// Idiomas de la interfaz: español e inglés. Por defecto, el del sistema.
//
//   t("clave", { variable })        texto en el idioma activo; vale dentro y fuera de React
//   tRich("clave", { nombre: <b/> }) igual, con nodos de React como variables
//   useLanguage()                   idioma activo; quien lo usa se repinta al cambiarlo
//
// Los textos viven en `es/` y `en/`, por secciones con las mismas claves. Las variables
// (`{nombre}`) se comprueban al compilar contra el texto español. Un texto con plural es
// `{ one, other }` y se elige con la variable `count`.
import { createElement, Fragment, useSyncExternalStore, type ReactNode } from "react";
import { en } from "./en";
import { es } from "./es";
import type { Plural } from "./types";

export type Language = "es" | "en";
export type LanguagePreference = "system" | Language;

export const LANGUAGE_PREFERENCES: LanguagePreference[] = ["system", "es", "en"];

type Messages = typeof es;
export type MessageKey = keyof Messages;

const DICTIONARIES: Record<Language, { readonly [K in MessageKey]: string | Plural }> = { es, en };

const STORAGE_KEY = "sshpro.language";

/** Español si el primer idioma preferido del sistema es español; inglés en cualquier otro caso. */
export function detectSystemLanguage(): Language {
  if (typeof navigator === "undefined") return "en";
  const first = navigator.languages?.[0] ?? navigator.language ?? "";
  return first.toLowerCase().startsWith("es") ? "es" : "en";
}

function loadPreference(): LanguagePreference {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === "es" || saved === "en" ? saved : "system";
  } catch {
    return "system";
  }
}

let preference: LanguagePreference = loadPreference();
let language: Language = preference === "system" ? detectSystemLanguage() : preference;
const listeners = new Set<() => void>();

function apply() {
  const next = preference === "system" ? detectSystemLanguage() : preference;
  if (typeof document !== "undefined") document.documentElement.lang = next;
  if (next === language) return false;
  language = next;
  pluralRules = null;
  return true;
}

function notify() {
  for (const listener of [...listeners]) listener();
}

apply();
if (typeof window !== "undefined") {
  // Con «Sistema», la app sigue al sistema si este cambia de idioma con ella abierta.
  window.addEventListener("languagechange", () => {
    if (preference === "system" && apply()) notify();
  });
}

/** Idioma activo (ya resuelto). También sirve de `locale` para `Intl`. */
export const getLanguage = (): Language => language;
export const getLanguagePreference = (): LanguagePreference => preference;

/** Cambia la preferencia, la guarda y repinta la interfaz. */
export function setLanguagePreference(next: LanguagePreference) {
  if (next === preference) return;
  preference = next;
  try {
    if (next === "system") localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Sin almacenamiento, la preferencia vale hasta cerrar la app.
  }
  apply();
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Idioma activo. `App` lo usa en la raíz: al cambiar se repinta todo el árbol. */
export const useLanguage = (): Language => useSyncExternalStore(subscribe, getLanguage);
export const useLanguagePreference = (): LanguagePreference =>
  useSyncExternalStore(subscribe, getLanguagePreference);

// --- Textos -----------------------------------------------------------------

type Vars<S extends string> = S extends `${string}{${infer V}}${infer Rest}` ? V | Vars<Rest> : never;
type MessageVars<M> = M extends string
  ? Vars<M>
  : M extends Plural
    ? Vars<M["one"] | M["other"]> | "count"
    : never;
type Params<K extends MessageKey, V> = [MessageVars<Messages[K]>] extends [never]
  ? []
  : [params: { readonly [P in MessageVars<Messages[K]>]: P extends "count" ? number : V }];

/** Claves de textos sin variables: las que se pueden guardar en una tabla y resolver después. */
export type PlainKey = {
  [K in MessageKey]: [MessageVars<Messages[K]>] extends [never] ? K : never;
}[MessageKey];

let pluralRules: Intl.PluralRules | null = null;

function template(key: MessageKey, params: Readonly<Record<string, unknown>> | undefined): string {
  const message = DICTIONARIES[language][key];
  if (typeof message === "string") return message;
  pluralRules ??= new Intl.PluralRules(language);
  return pluralRules.select(Number(params?.count)) === "one" ? message.one : message.other;
}

/** Texto de `key` en el idioma activo, con sus variables. */
export function t<K extends MessageKey>(key: K, ...[params]: Params<K, string | number>): string {
  const text = template(key, params);
  if (!params) return text;
  const values = params as Readonly<Record<string, string | number>>;
  return text.replace(/\{(\w+)\}/g, (whole, name: string) =>
    name in values ? String(values[name]) : whole,
  );
}

/** Como `t`, pero las variables pueden ser nodos de React (un nombre en negrita, un enlace…). */
export function tRich<K extends MessageKey>(key: K, ...[params]: Params<K, ReactNode>): ReactNode {
  const values = (params ?? {}) as Readonly<Record<string, ReactNode>>;
  return template(key, values)
    .split(/(\{\w+\})/)
    .map((part, i) => {
      const name = /^\{(\w+)\}$/.exec(part)?.[1];
      return createElement(Fragment, { key: i }, name !== undefined && name in values ? values[name] : part);
    });
}

/** Une una lista con el separador del idioma: «a, b y c» / "a, b, and c". */
export function formatList(items: string[]): string {
  return new Intl.ListFormat(language, { style: "long", type: "conjunction" }).format(items);
}
