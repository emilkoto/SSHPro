import { useRef, useState, type FormEvent } from "react";
import type { HostKeyPromptEvent, SecretPromptEvent } from "../ipc";
import { IconKey, IconShield } from "../icons";
import { Modal } from "./Modal";

export function HostKeyDialog({
  prompt,
  active,
  onAnswer,
}: {
  prompt: HostKeyPromptEvent;
  /** El panel tiene el foco: el diálogo puede tomar el teclado. */
  active: boolean;
  onAnswer: (accept: boolean) => void;
}) {
  const changed = prompt.previous_fingerprint !== null;
  const target = `${prompt.host}:${prompt.port}`;

  return (
    <Modal
      scope="pane"
      active={active}
      tone={changed ? "danger" : "default"}
      icon={<IconShield size={20} />}
      title={changed ? "¡La clave del servidor ha cambiado!" : "Servidor desconocido"}
      onClose={() => onAnswer(false)}
      width={540}
      footer={
        changed ? (
          <>
            <button className="btn btn--danger-outline" onClick={() => onAnswer(true)}>
              Aceptar la clave nueva de todos modos
            </button>
            <button className="btn btn--primary" onClick={() => onAnswer(false)} data-autofocus>
              Rechazar y desconectar
            </button>
          </>
        ) : (
          <>
            <button className="btn" onClick={() => onAnswer(false)}>
              Rechazar
            </button>
            <button className="btn btn--primary" onClick={() => onAnswer(true)} data-autofocus>
              Confiar y continuar
            </button>
          </>
        )
      }
    >
      {changed ? (
        <div className="alert alert--danger" role="alert">
          <strong>Posible suplantación del servidor.</strong> La huella que presenta{" "}
          <span className="mono">{target}</span> no coincide con la que tenías guardada. Alguien
          podría estar interceptando la conexión. Si no sabes con certeza que el servidor fue
          reinstalado o cambió su clave, rechaza y consulta con quien lo administra.
        </div>
      ) : (
        <p className="modal__text">
          Es la primera vez que te conectas a este servidor. Comprueba que la huella coincide con
          la que te ha dado su administrador antes de confiar en él.
        </p>
      )}
      <dl className="facts">
        <dt>Servidor</dt>
        <dd className="mono">{target}</dd>
        <dt>Tipo de clave</dt>
        <dd className="mono">{prompt.key_type}</dd>
        {changed && (
          <>
            <dt>Huella guardada</dt>
            <dd className="mono fingerprint">{prompt.previous_fingerprint}</dd>
          </>
        )}
        <dt>{changed ? "Huella nueva" : "Huella"}</dt>
        <dd className={`mono fingerprint${changed ? " fingerprint--changed" : ""}`}>
          {prompt.fingerprint}
        </dd>
      </dl>
    </Modal>
  );
}

export function SecretDialog({
  prompt,
  hostName,
  active,
  onAnswer,
}: {
  prompt: SecretPromptEvent;
  active: boolean;
  hostName: string;
  onAnswer: (secret: string | null, remember: boolean) => void;
}) {
  // Campo no controlado: el secreto nunca pasa por el estado de React.
  const inputRef = useRef<HTMLInputElement>(null);
  const [remember, setRemember] = useState(false);
  const isPassword = prompt.kind === "password";

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const input = inputRef.current;
    if (!input) return;
    const secret = input.value;
    input.value = "";
    onAnswer(secret, remember);
  };

  const cancel = () => {
    if (inputRef.current) inputRef.current.value = "";
    onAnswer(null, false);
  };

  return (
    <Modal
      scope="pane"
      active={active}
      icon={<IconKey size={20} />}
      title={isPassword ? "Contraseña" : "Passphrase de la clave"}
      onClose={cancel}
      width={420}
      footer={
        <>
          <button type="button" className="btn" onClick={cancel}>
            Cancelar
          </button>
          <button type="submit" form="secret-form" className="btn btn--primary">
            Continuar
          </button>
        </>
      }
    >
      <form id="secret-form" className="form" onSubmit={submit}>
        {prompt.retry && (
          <div className="alert alert--warn" role="alert">
            {isPassword
              ? "La contraseña no es correcta. Inténtalo de nuevo."
              : "La passphrase no es correcta. Inténtalo de nuevo."}
          </div>
        )}
        <label className="field">
          <span className="field__label">
            {isPassword
              ? `Contraseña para ${hostName}`
              : `Passphrase de la clave privada de ${hostName}`}
          </span>
          <input
            ref={inputRef}
            type="password"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            data-autofocus
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
          />
          Recordar en el llavero del sistema
        </label>
      </form>
    </Modal>
  );
}
