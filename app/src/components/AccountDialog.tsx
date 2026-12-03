import { useState } from "react";
import type { AccountState, SyncStatus } from "../ipc";
import { IconShield } from "../icons";
import { AccountSignedIn } from "./AccountSignedIn";
import { AccountSignedOut } from "./AccountSignedOut";
import { CopyField } from "./CopyField";
import { Modal } from "./Modal";

type Props = {
  account: AccountState;
  sync: SyncStatus;
  onAccount: (account: AccountState) => void;
  /** Sesión iniciada o cerrada: volver a pedir cuenta, bóveda y estado. */
  onSessionChanged: () => Promise<void> | void;
  onClose: () => void;
};

export function AccountDialog({ account, sync, onAccount, onSessionChanged, onClose }: Props) {
  // Solo vive aquí mientras se muestra; se borra al continuar.
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);

  if (recoveryKey !== null) {
    return <RecoveryKeyStep recoveryKey={recoveryKey} onDone={() => setRecoveryKey(null)} />;
  }
  if (account.signed_in) {
    return (
      <AccountSignedIn account={account} sync={sync} onSignedOut={onSessionChanged} onClose={onClose} />
    );
  }
  return (
    <AccountSignedOut
      account={account}
      onAccount={onAccount}
      onSignedIn={(next) => {
        onAccount(next);
        void onSessionChanged();
      }}
      onRegistered={(key) => {
        setRecoveryKey(key);
        void onSessionChanged();
      }}
      onClose={onClose}
    />
  );
}

/** Paso obligatorio tras crear la cuenta: no se cierra con Escape ni con clic fuera. */
function RecoveryKeyStep({ recoveryKey, onDone }: { recoveryKey: string; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <Modal
      title="Guarda tu clave de recuperación"
      icon={<IconShield size={20} />}
      onClose={() => {}}
      width={520}
      footer={
        <button type="button" className="btn btn--primary" disabled={!saved} onClick={onDone}>
          Continuar
        </button>
      }
    >
      <div className="account">
        <p className="modal__text">
          Tu cuenta está creada. Esta clave es la <strong>única forma de recuperarla</strong> si
          olvidas la contraseña. Solo se muestra esta vez.
        </p>
        <CopyField value={recoveryKey} label="Clave de recuperación" />
        <p className="alert alert--warn">
          Nadie puede restablecer tu contraseña, ni siquiera el administrador del servidor: tus
          datos van cifrados con ella. Sin la contraseña y sin esta clave, se pierden.
        </p>
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          La he guardado en un lugar seguro
        </label>
      </div>
    </Modal>
  );
}
