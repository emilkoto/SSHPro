import { useState, type ReactNode } from "react";
import { t, tRich } from "../i18n";
import { IconShield } from "../icons";
import { CopyField } from "./CopyField";
import { Modal } from "./Modal";

type Props = {
  recoveryKey: string;
  /** Frase inicial: qué acaba de pasar. */
  intro?: ReactNode;
  onDone: () => void;
};

/** Paso obligatorio tras crear la cuenta o elegir contraseña: no se cierra con Escape ni con clic fuera. */
export function RecoveryKeyStep({ recoveryKey, intro = t("recovery.introCreated"), onDone }: Props) {
  const [saved, setSaved] = useState(false);
  return (
    <Modal
      title={t("recovery.title")}
      icon={<IconShield size={20} />}
      onClose={() => {}}
      width={520}
      footer={
        <button type="button" className="btn btn--primary" disabled={!saved} onClick={onDone}>
          {t("common.continue")}
        </button>
      }
    >
      <div className="account">
        <p className="modal__text">
          {tRich("recovery.body", { intro, onlyWay: <strong>{t("recovery.onlyWay")}</strong> })}
        </p>
        <CopyField value={recoveryKey} label={t("recovery.label")} />
        <p className="alert alert--warn">
          {t("recovery.warning")}
        </p>
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          {t("recovery.saved")}
        </label>
      </div>
    </Modal>
  );
}
