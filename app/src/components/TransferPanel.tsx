import type { Id, Transfer } from "../ipc";
import { IconChevron, IconClose, IconDownload, IconUpload } from "../icons";
import { formatBytes, formatDuration } from "../sftpUtil";

/** Transferencia con la velocidad calculada en la interfaz (bytes/s; null = aún sin datos). */
export type TransferView = Transfer & { speed: number | null };

type Props = {
  transfers: TransferView[];
  open: boolean;
  onToggle: () => void;
  onCancel: (id: Id) => void;
  onClear: () => void;
};

const STATE_TEXT: Record<Transfer["state"], string> = {
  queued: "En cola",
  running: "En curso",
  done: "Terminada",
  error: "Error",
  cancelled: "Cancelada",
};

const isActive = (t: Transfer) => t.state === "queued" || t.state === "running";
const percent = (done: number, total: number) =>
  total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0;

function summary(transfers: TransferView[]): string {
  const running = transfers.filter((t) => t.state === "running");
  const queued = transfers.filter((t) => t.state === "queued").length;
  const errors = transfers.filter((t) => t.state === "error").length;
  const parts: string[] = [];
  if (running.length > 0 || queued > 0) {
    const active = transfers.filter(isActive);
    const done = active.reduce((sum, t) => sum + t.transferred, 0);
    const total = active.reduce((sum, t) => sum + t.total, 0);
    parts.push(`${running.length} en curso`);
    if (queued > 0) parts.push(`${queued} en cola`);
    parts.push(`${percent(done, total)} %`);
    const speed = running.reduce((sum, t) => sum + (t.speed ?? 0), 0);
    if (speed > 0) parts.push(`${formatBytes(speed)}/s`);
  } else {
    const done = transfers.filter((t) => t.state === "done").length;
    const cancelled = transfers.filter((t) => t.state === "cancelled").length;
    if (done > 0) parts.push(done === 1 ? "1 terminada" : `${done} terminadas`);
    if (cancelled > 0) parts.push(cancelled === 1 ? "1 cancelada" : `${cancelled} canceladas`);
  }
  if (errors > 0) parts.push(errors === 1 ? "1 con error" : `${errors} con error`);
  return parts.join(" · ");
}

export function TransferPanel({ transfers, open, onToggle, onCancel, onClear }: Props) {
  if (transfers.length === 0) return null;
  const hasFinished = transfers.some((t) => !isActive(t));
  const hasErrors = transfers.some((t) => t.state === "error");
  const working = transfers.some(isActive);

  return (
    <section className={`transfers${open ? " is-open" : ""}`} aria-label="Transferencias">
      <header className="transfers__head">
        <button className="transfers__toggle" aria-expanded={open} onClick={onToggle}>
          <span className={`chevron${open ? " is-open" : ""}`}>
            <IconChevron size={14} />
          </span>
          <strong>Transferencias</strong>
          {working && <span className="dot dot--connecting" aria-hidden="true" />}
          <span className={`transfers__summary${hasErrors ? " transfers__summary--error" : ""}`}>
            {summary(transfers)}
          </span>
        </button>
        {hasFinished && (
          <button className="btn btn--sm transfers__clear" onClick={onClear}>
            Limpiar terminadas
          </button>
        )}
      </header>

      {open && (
        <ul className="transfers__list">
          {transfers.map((t) => {
            const pct = t.state === "done" ? 100 : percent(t.transferred, t.total);
            const remaining =
              t.state === "running" && t.speed && t.speed > 0
                ? formatDuration((t.total - t.transferred) / t.speed)
                : null;
            const upload = t.direction === "upload";
            return (
              <li key={t.id} className={`transfer transfer--${t.state}`}>
                <span
                  className="transfer__dir"
                  title={upload ? `Subida a ${t.remote_path}` : `Descarga a ${t.local_path}`}
                >
                  {upload ? <IconUpload size={14} /> : <IconDownload size={14} />}
                  <span className="sr-only">{upload ? "Subida" : "Descarga"}</span>
                </span>
                <div className="transfer__main">
                  <div className="transfer__top">
                    <span className="transfer__name" title={upload ? t.remote_path : t.local_path}>
                      {t.name}
                    </span>
                    <span className="transfer__state">{STATE_TEXT[t.state]}</span>
                  </div>
                  <div
                    className="transfer__bar"
                    role="progressbar"
                    aria-label={`Progreso de ${t.name}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct}
                  >
                    <span style={{ width: `${pct}%` }} />
                  </div>
                  <div className="transfer__meta">
                    {t.state === "error" ? (
                      <span className="transfer__error">{t.error ?? "Error desconocido"}</span>
                    ) : (
                      <>
                        <span>
                          {t.state === "done"
                            ? formatBytes(t.total)
                            : `${formatBytes(t.transferred)} de ${formatBytes(t.total)}`}
                        </span>
                        {t.state === "running" && <span>{pct} %</span>}
                        {t.state === "running" && t.speed !== null && <span>{formatBytes(t.speed)}/s</span>}
                        {remaining && <span>quedan {remaining}</span>}
                      </>
                    )}
                  </div>
                </div>
                {isActive(t) ? (
                  <button
                    className="icon-btn icon-btn--danger"
                    title="Cancelar"
                    aria-label={`Cancelar la transferencia de ${t.name}`}
                    onClick={() => onCancel(t.id)}
                  >
                    <IconClose size={12} />
                  </button>
                ) : (
                  <span className="transfer__spacer" />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
