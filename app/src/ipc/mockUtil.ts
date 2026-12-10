import type { Id } from "./types";

export const uuid = (): Id => crypto.randomUUID();
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const clone = <T,>(v: T): T => structuredClone(v);

export function fakeFingerprint(seed: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let h = 2166136261;
  let out = "";
  for (let i = 0; i < 43; i++) {
    for (const ch of seed + i) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    out += alphabet[(h >>> 0) % 64];
  }
  return `SHA256:${out}`;
}

export function randomCode(groups: number, size: number): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(groups * size));
  let out = "";
  bytes.forEach((b, i) => {
    if (i > 0 && i % size === 0) out += "-";
    out += alphabet[b % alphabet.length];
  });
  return out;
}

/** Línea pública OpenSSH inventada pero con forma creíble. */
export function fakePublicKey(keyType: string, comment: string, seed: string): string {
  const body = fakeFingerprint(seed).slice(7) + fakeFingerprint(seed + "#").slice(7, 32);
  const prefix = keyType.startsWith("ssh-rsa")
    ? "AAAAB3NzaC1yc2E"
    : keyType.startsWith("ecdsa")
      ? "AAAAE2VjZHNhLXNoYTItbmlzdHA"
      : "AAAAC3NzaC1lZDI1NTE5AAAAI";
  return `${keyType} ${prefix}${body} ${comment.trim().replace(/\s+/g, "-")}`;
}
