import { useState } from "react";
import type { UpdateInfo } from "../ipc";
import { t } from "../i18n";
import { IconChevron, IconDownload } from "../icons";
import { formatBytes } from "../sftpUtil";
import type { UpdateInstall } from "../updater";

type Props = {
  info: UpdateInfo;
  install: UpdateInstall;
  /** «Actualizar y reiniciar» y «Reintentar». */
  onInstall: () => void;
  /** «Más tarde». */
  onLater: () => void;
};

/** Aviso de versión nueva sobre el área principal: notas, instalar o dejarlo para más tarde. */
export function UpdateBanner({ info, install, onInstall, onLater }: Props) {
  const [notesOpen, setNotesOpen] = useState(false);
  const { phase } = install;
  const working = phase === "downloading" || phase === "installing";
  const percent =
    phase === "downloading" && install.total !== null && install.total > 0
      ? Math.min(100, Math.floor((install.downloaded / install.total) * 100))
      : null;

  let text: string;
  if (phase === "downloading") {
    text = install.started
      ? t("update.downloading", {
          version: info.version,
          progress: percent !== null ? t("format.percent", { value: percent }) : formatBytes(install.downloaded),
        })
      : t("update.starting", { version: info.version });
  } else if (phase === "installing") text = t("update.installing");
  else if (phase === "restart") text = t("update.restartPending");
  else if (phase === "error") text = t("update.failed", { error: install.message });
  else text = t("update.available", { version: info.version });

  return (
    <section
      className={`update-banner${phase === "error" ? " update-banner--error" : ""}`}
      role={phase === "error" ? "alert" : "status"}
    >
      <div className="update-banner__row">
        <span className="update-banner__icon">
          {working ? <span className="spinner" aria-hidden="true" /> : <IconDownload />}
        </span>
        <strong className="update-banner__text">{text}</strong>
        {info.notes !== null && (
          <button
            className="update-banner__notes-toggle"
            aria-expanded={notesOpen}
            onClick={() => setNotesOpen((open) => !open)}
          >
            {notesOpen ? t("update.notes.hide") : t("update.notes.show")}
            <span className={`chevron${notesOpen ? " is-open" : ""}`}>
              <IconChevron size={12} />
            </span>
          </button>
        )}
        <span className="update-banner__space" />
        {!working && phase !== "restart" && (
          <>
            <button className="btn btn--sm" onClick={onLater}>
              {t("update.later")}
            </button>
            <button className="btn btn--sm btn--primary" onClick={onInstall}>
              {phase === "error" ? t("common.retry") : t("update.install")}
            </button>
          </>
        )}
      </div>
      {phase === "downloading" && percent !== null && (
        <div
          className="transfer__bar update-banner__bar"
          role="progressbar"
          aria-label={t("update.progressAria")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span style={{ width: `${percent}%` }} />
        </div>
      )}
      {notesOpen && info.notes !== null && (
        <p className="update-banner__notes" aria-label={t("update.notes.aria", { version: info.version })}>
          {info.notes}
        </p>
      )}
    </section>
  );
}
