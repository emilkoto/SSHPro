import { useState } from "react";
import type { AccountState, SyncStatus } from "../ipc";
import { AccountSignedIn } from "./AccountSignedIn";
import { AccountSignedOut } from "./AccountSignedOut";
import { RecoveryKeyStep } from "./RecoveryKeyStep";

type Props = {
  account: AccountState;
  sync: SyncStatus;
  onAccount: (account: AccountState) => void;
  /** Sesión iniciada o cerrada: volver a pedir cuenta, bóveda y estado. */
  onSessionChanged: () => Promise<void> | void;
  /** Abre el panel de administración (solo se ofrece al administrador del servidor). */
  onOpenAdmin: () => void;
  onClose: () => void;
};

export function AccountDialog({ account, sync, onAccount, onSessionChanged, onOpenAdmin, onClose }: Props) {
  // Solo vive aquí mientras se muestra; se borra al continuar.
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);

  if (recoveryKey !== null) {
    return <RecoveryKeyStep recoveryKey={recoveryKey} onDone={() => setRecoveryKey(null)} />;
  }
  if (account.signed_in) {
    return (
      <AccountSignedIn
        account={account}
        sync={sync}
        onSignedOut={onSessionChanged}
        onOpenAdmin={onOpenAdmin}
        onClose={onClose}
      />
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
