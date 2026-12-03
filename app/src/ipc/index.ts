import type { Backend } from "./backend";
import { createMockBackend } from "./mock";
import { tauriBackend } from "./tauri";

export type * from "./types";
export type { Backend } from "./backend";

/** La interfaz corre dentro de la ventana de Tauri (no en un navegador con el núcleo simulado). */
export const insideTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** Fuera de Tauri (navegador con `npm run dev`) se usa el núcleo simulado en memoria. */
export const backend: Backend = insideTauri ? tauriBackend : createMockBackend();

export function errorMessage(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
