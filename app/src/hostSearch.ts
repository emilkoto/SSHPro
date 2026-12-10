import type { Host } from "./ipc";

/** `q` en minúsculas: todas sus palabras aparecen en algún dato del host. */
export function hostMatches(host: Host, q: string): boolean {
  const hay = [
    host.name,
    host.username,
    host.notes,
    ...host.tags,
    ...host.endpoints.flatMap((e) => [e.label, e.address]),
  ]
    .join("\n")
    .toLowerCase();
  return q.split(/\s+/).every((word) => hay.includes(word));
}
