import { useState, type FormEvent } from "react";
import { backend, errorMessage, type Host, type Id, type SshKey } from "../ipc";
import { IconEdit, IconKey, IconPlus, IconTrash } from "../icons";
import { Modal } from "./Modal";

type Props = {
  keys: SshKey[];
  hosts: Host[];
  /** Team donde se importan las claves nuevas (null = personal). */
  teamId: Id | null;
  /** Nombre del team; null si solo hay uno. */
  teamName: string | null;
  /** Team de solo lectura: sin importar, renombrar ni eliminar. */
  readonly: boolean;
  /** Algo cambió en el núcleo: volver a pedir la bóveda. */
  onChanged: () => Promise<void> | void;
  onClose: () => void;
};

type RowMode = { id: Id; kind: "rename" | "delete" } | null;

export function KeysDialog({ keys, hosts, teamId, teamName, readonly, onChanged, onClose }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<RowMode>(null);
  const [name, setName] = useState("");

  const usedBy = (id: Id) => hosts.filter((h) => h.auth.type === "key" && h.auth.key_id === id);

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      setMode(null);
      await onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const submitRename = (e: FormEvent, key: SshKey) => {
    e.preventDefault();
    const next = name.trim();
    if (!next) {
      setError("El nombre es obligatorio.");
      return;
    }
    if (next === key.name) {
      setMode(null);
      return;
    }
    void run(() => backend.keyRename(key.id, next));
  };

  const sorted = [...keys].sort((a, b) => a.name.localeCompare(b.name, "es"));

  return (
    <Modal
      title={teamName ? `Claves SSH · ${teamName}` : "Claves SSH"}
      icon={<IconKey size={20} />}
      // Escape cancela primero la edición en curso.
      onClose={() => (mode ? setMode(null) : onClose())}
      width={620}
      footer={
        <>
          {error && (
            <span className="form-error form-error--footer" role="alert">
              {error}
            </span>
          )}
          {!readonly && (
            <button
              className="btn btn--primary"
              disabled={busy}
              onClick={() => void run(() => backend.keyImport(teamId))}
              data-autofocus
            >
              <IconPlus /> Importar clave…
            </button>
          )}
          <button className="btn" onClick={onClose}>
            Cerrar
          </button>
        </>
      }
    >
      <p className="modal__text keys__intro">
        Las claves privadas se guardan cifradas dentro de la app; su contenido nunca se muestra
        aquí.{" "}
        {teamName && `Estas son las del team ${teamName}: las pueden usar todos sus miembros.`}
        {readonly && " Es un team de solo lectura: no puedes cambiarlas."}
      </p>
      {sorted.length === 0 ? (
        <p className="keys__empty">
          {readonly
            ? "Este team no tiene claves."
            : "Todavía no hay claves. Importa una para usarla en tus hosts."}
        </p>
      ) : (
        <ul className="keys">
          {sorted.map((key) => {
            const users = usedBy(key.id);
            const inUse = users.length > 0;
            const usersText = users.map((h) => h.name).join(", ");
            return (
              <li key={key.id} className="keys__item">
                <div className="keys__main">
                  {mode?.id === key.id && mode.kind === "rename" ? (
                    <form className="form keys__rename" onSubmit={(e) => submitRename(e, key)}>
                      <input
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        aria-label={`Nuevo nombre de ${key.name}`}
                        autoComplete="off"
                        spellCheck={false}
                        autoFocus
                        onFocus={(e) => e.target.select()}
                      />
                      <button type="submit" className="btn btn--sm btn--primary" disabled={busy}>
                        Guardar
                      </button>
                      <button type="button" className="btn btn--sm" onClick={() => setMode(null)}>
                        Cancelar
                      </button>
                    </form>
                  ) : (
                    <div className="keys__name">{key.name}</div>
                  )}
                  <div className="keys__meta mono">
                    {key.key_type ?? "tipo desconocido"}
                    {" · "}
                    {key.fingerprint ?? "huella no disponible sin la passphrase"}
                  </div>
                  <div className="keys__badges">
                    {key.encrypted && <span className="tag">protegida con passphrase</span>}
                    {key.passphrase_saved && (
                      <span className="tag tag--accent">passphrase guardada</span>
                    )}
                    <span className="tag" title={usersText || undefined}>
                      {inUse
                        ? `usada por ${users.length} ${users.length === 1 ? "host" : "hosts"}`
                        : "sin usar"}
                    </span>
                  </div>
                  {mode?.id === key.id && mode.kind === "delete" && (
                    <div className="keys__confirm" role="alert">
                      <span>¿Eliminar «{key.name}»? No se puede deshacer.</span>
                      <button className="btn btn--sm" onClick={() => setMode(null)} autoFocus>
                        Cancelar
                      </button>
                      <button
                        className="btn btn--sm btn--danger"
                        disabled={busy}
                        onClick={() => void run(() => backend.keyDelete(key.id))}
                      >
                        Eliminar
                      </button>
                    </div>
                  )}
                </div>
                <div className="keys__actions">
                  {key.passphrase_saved && (
                    <button
                      className="btn btn--sm"
                      disabled={busy}
                      onClick={() => void run(() => backend.keyForgetPassphrase(key.id))}
                    >
                      Olvidar passphrase
                    </button>
                  )}
                  {!readonly && (
                    <>
                      <button
                        className="icon-btn"
                        title="Renombrar"
                        aria-label={`Renombrar ${key.name}`}
                        onClick={() => {
                          setName(key.name);
                          setError(null);
                          setMode({ id: key.id, kind: "rename" });
                        }}
                      >
                        <IconEdit />
                      </button>
                      <button
                        className="icon-btn icon-btn--danger"
                        title={
                          inUse
                            ? `No se puede eliminar: la usan ${usersText}`
                            : "Eliminar"
                        }
                        aria-label={
                          inUse
                            ? `Eliminar ${key.name} (no disponible: la usan ${usersText})`
                            : `Eliminar ${key.name}`
                        }
                        disabled={inUse}
                        onClick={() => {
                          setError(null);
                          setMode({ id: key.id, kind: "delete" });
                        }}
                      >
                        <IconTrash />
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Modal>
  );
}
