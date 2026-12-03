import type { SyncStatus } from "../ipc";
import { syncLabel } from "../account";

/** Punto de estado + etiqueta, según los eventos `sync_status`. */
export function SyncIndicator({ status }: { status: SyncStatus }) {
  return (
    <span className="sync" title={status.message ?? undefined}>
      <span className={`dot dot--sync-${status.state}`} aria-hidden="true" />
      <span className="sync__label">{syncLabel(status)}</span>
    </span>
  );
}
