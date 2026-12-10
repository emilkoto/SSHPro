import type { Id, Transfer } from "../ipc";
import { t, type MessageKey } from "../i18n";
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

const STATE_TEXT = {
  queued: "transfer.state.queued",
  running: "transfer.state.running",
  done: "transfer.state.done",
  error: "transfer.state.error",
  cancelled: "transfer.state.cancelled",
} as const satisfies Record<Transfer["state"], MessageKey>;

const isActive = (x: Transfer) => x.state === "queued" || x.state === "running";
const percent = (done: number, total: number) =>
  total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0;

function summary(transfers: TransferView[]): string {
  const running = transfers.filter((x) => x.state === "running");
  const queued = transfers.filter((x) => x.state === "queued").length;
  const errors = transfers.filter((x) => x.state === "error").length;
  const parts: string[] = [];
  if (running.length > 0 || queued > 0) {
    const active = transfers.filter(isActive);
    const done = active.reduce((sum, x) => sum + x.transferred, 0);
    const total = active.reduce((sum, x) => sum + x.total, 0);
    parts.push(t("transfer.summary.running", { count: running.length }));
    if (queued > 0) parts.push(t("transfer.summary.queued", { count: queued }));
    parts.push(t("format.percent", { value: percent(done, total) }));
    const speed = running.reduce((sum, x) => sum + (x.speed ?? 0), 0);
    if (speed > 0) parts.push(`${formatBytes(speed)}/s`);
  } else {
    const done = transfers.filter((x) => x.state === "done").length;
    const cancelled = transfers.filter((x) => x.state === "cancelled").length;
    if (done > 0) parts.push(t("transfer.summary.done", { count: done }));
    if (cancelled > 0) parts.push(t("transfer.summary.cancelled", { count: cancelled }));
  }
  if (errors > 0) parts.push(t("transfer.summary.errors", { count: errors }));
  return parts.join(" · ");
}

export function TransferPanel({ transfers, open, onToggle, onCancel, onClear }: Props) {
  if (transfers.length === 0) return null;
  const hasFinished = transfers.some((x) => !isActive(x));
  const hasErrors = transfers.some((x) => x.state === "error");
  const working = transfers.some(isActive);

  return (
    <section className={`transfers${open ? " is-open" : ""}`} aria-label={t("transfer.title")}>
      <header className="transfers__head">
        <button className="transfers__toggle" aria-expanded={open} onClick={onToggle}>
          <span className={`chevron${open ? " is-open" : ""}`}>
            <IconChevron size={14} />
          </span>
          <strong>{t("transfer.title")}</strong>
          {working && <span className="dot dot--connecting" aria-hidden="true" />}
          <span className={`transfers__summary${hasErrors ? " transfers__summary--error" : ""}`}>
            {summary(transfers)}
          </span>
        </button>
        {hasFinished && (
          <button className="btn btn--sm transfers__clear" onClick={onClear}>
            {t("transfer.clearFinished")}
          </button>
        )}
      </header>

      {open && (
        <ul className="transfers__list">
          {transfers.map((x) => {
            const pct = x.state === "done" ? 100 : percent(x.transferred, x.total);
            const remaining =
              x.state === "running" && x.speed && x.speed > 0
                ? formatDuration((x.total - x.transferred) / x.speed)
                : null;
            const upload = x.direction === "upload";
            return (
              <li key={x.id} className={`transfer transfer--${x.state}`}>
                <span
                  className="transfer__dir"
                  title={
                    upload
                      ? t("transfer.uploadTo", { path: x.remote_path })
                      : t("transfer.downloadTo", { path: x.local_path })
                  }
                >
                  {upload ? <IconUpload size={14} /> : <IconDownload size={14} />}
                  <span className="sr-only">{upload ? t("transfer.upload") : t("transfer.download")}</span>
                </span>
                <div className="transfer__main">
                  <div className="transfer__top">
                    <span className="transfer__name" title={upload ? x.remote_path : x.local_path}>
                      {x.name}
                    </span>
                    <span className="transfer__state">{t(STATE_TEXT[x.state])}</span>
                  </div>
                  <div
                    className="transfer__bar"
                    role="progressbar"
                    aria-label={t("transfer.progressOf", { name: x.name })}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct}
                  >
                    <span style={{ width: `${pct}%` }} />
                  </div>
                  <div className="transfer__meta">
                    {x.state === "error" ? (
                      <span className="transfer__error">{x.error ?? t("transfer.unknownError")}</span>
                    ) : (
                      <>
                        <span>
                          {x.state === "done"
                            ? formatBytes(x.total)
                            : t("transfer.partial", { done: formatBytes(x.transferred), total: formatBytes(x.total) })}
                        </span>
                        {x.state === "running" && <span>{t("format.percent", { value: pct })}</span>}
                        {x.state === "running" && x.speed !== null && <span>{formatBytes(x.speed)}/s</span>}
                        {remaining && <span>{t("transfer.remaining", { time: remaining })}</span>}
                      </>
                    )}
                  </div>
                </div>
                {isActive(x) ? (
                  <button
                    className="icon-btn icon-btn--danger"
                    title={t("common.cancel")}
                    aria-label={t("transfer.cancelAria", { name: x.name })}
                    onClick={() => onCancel(x.id)}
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
