import { useState, type ReactNode } from "react";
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
export function RecoveryKeyStep({ recoveryKey, intro = "Tu cuenta está creada.", onDone }: Props) {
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
          {intro} Esta clave es la <strong>única forma de recuperar la cuenta</strong> si olvidas
          la contraseña. Solo se muestra esta vez.
        </p>
        <CopyField value={recoveryKey} label="Clave de recuperación" />
        <p className="alert alert--warn">
          Nadie puede devolverte tus datos si olvidas la contraseña, ni siquiera el administrador
          del servidor: van cifrados con ella. Sin la contraseña y sin esta clave, se pierden.
        </p>
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          La he guardado en un lugar seguro
        </label>
      </div>
    </Modal>
  );
}
