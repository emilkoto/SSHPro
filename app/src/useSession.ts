// Ciclo de vida de una sesión (terminal o SFTP): conexión, avisos de huella y de
// secreto, cierre y reconexión. Lo comparten TerminalPane y SftpPane.
//
// Una sesión puede cambiar de ventana sin cortarse: la ventana que la tiene la
// suelta (`detach`) y entrega una instantánea; la que la recibe (`adopt`) se
// engancha a la misma sesión del núcleo en vez de abrir otra.
import { useCallback, useEffect, useRef, useState } from "react";
import {
  backend,
  errorMessage,
  type HostKeyPromptEvent,
  type Id,
  type SecretPromptEvent,
  type SessionEvent,
  type SessionKind,
  type SessionStage,
} from "./ipc";
import { t } from "./i18n";

export type TabState = "connecting" | "attention" | "connected" | "closed";
export type Closed = { reason: string | null; exit_status: number | null };
type Status = { stage: SessionStage; label: string | null };

/** Estado de una sesión al soltarla, para seguirla en otra ventana. */
export type SessionSnapshot = {
  /** Sesión viva en el núcleo, ya soltada; null si había terminado. */
  sessionId: Id | null;
  status: Status | null;
  closed: Closed | null;
  hostKey: HostKeyPromptEvent | null;
  secret: SecretPromptEvent | null;
};

type Options = {
  hostId: Id;
  endpointId: Id | null;
  kind: SessionKind;
  /** Sesión que viene de otra ventana: el primer intento la continúa en vez de abrir una. */
  adopt?: SessionSnapshot;
  /** Tamaño inicial del terminal (se ignora en SFTP). */
  size?: () => { cols: number; rows: number };
  /** Todos los eventos del intento actual, después de actualizar el estado común. */
  onEvent?: (event: SessionEvent) => void;
  /** Empieza un intento nuevo (no al continuar una sesión): limpiar el estado propio. */
  onAttempt?: () => void;
  onStateChange: (state: TabState) => void;
};

const ignore = () => {};
const ENDED: Closed = { reason: null, exit_status: null };

export function stageText(stage: SessionStage | null, label: string | null): string {
  switch (stage) {
    case "probing":
      return t("session.stage.probing");
    case "connecting":
      return label ? t("session.stage.connectingVia", { label }) : t("session.stage.connecting");
    case "authenticating":
      return t("session.stage.authenticating");
    default:
      return t("session.stage.starting");
  }
}

export function useSession({ hostId, endpointId, kind, adopt, size, onEvent, onAttempt, onStateChange }: Options) {
  /** Sesión viva del intento actual; null si no hay o ya terminó. */
  const sessionRef = useRef<Promise<Id> | null>(null);
  const cancelRef = useRef<() => void>(ignore);
  const detachRef = useRef<() => Promise<SessionSnapshot | null>>(async () => null);
  /** Solo cuenta la instantánea del montaje. */
  const adoptRef = useRef(adopt ?? null);
  const adopted = adoptRef.current;

  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<Status | null>(adopted?.status ?? null);
  const [closed, setClosed] = useState<Closed | null>(
    adopted ? (adopted.closed ?? (adopted.sessionId === null ? ENDED : null)) : null,
  );
  const [hostKey, setHostKey] = useState<HostKeyPromptEvent | null>(adopted?.hostKey ?? null);
  const [secret, setSecret] = useState<{ prompt: SecretPromptEvent; n: number } | null>(
    adopted?.secret ? { prompt: adopted.secret, n: 1 } : null,
  );
  /** Lo mismo que el estado, al día sin esperar al render: lo que se entrega al soltar. */
  const live = useRef<Omit<SessionSnapshot, "sessionId">>({
    status,
    closed,
    hostKey,
    secret: secret?.prompt ?? null,
  });

  const connected = status?.stage === "connected" && !closed;
  const tabState: TabState = closed
    ? "closed"
    : hostKey || secret
      ? "attention"
      : connected
        ? "connected"
        : "connecting";

  const sizeRef = useRef(size);
  sizeRef.current = size;
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;
  const onAttemptRef = useRef(onAttempt);
  onAttemptRef.current = onAttempt;
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  useEffect(() => onStateChangeRef.current(tabState), [tabState]);

  // Sesión: una por intento (el primero y cada "Reconectar").
  useEffect(() => {
    let disposed = false; // el efecto se desmontó: ignorar todo
    let ended = false; // la sesión ya no existe en el núcleo, o ya no es de esta ventana
    let started = false;
    let promise: Promise<Id> | null = null;
    let onDetached: (() => void) | null = null;
    const inherited = attempt === 0 ? adoptRef.current : null;

    if (!inherited) {
      live.current = { status: null, closed: null, hostKey: null, secret: null };
      setStatus(null);
      setClosed(null);
      setHostKey(null);
      setSecret(null);
      onAttemptRef.current?.();
    }

    const finish = (info: Closed) => {
      if (ended) return;
      ended = true;
      if (sessionRef.current === promise) sessionRef.current = null;
      live.current = { ...live.current, closed: info, hostKey: null, secret: null };
      setHostKey(null);
      setSecret(null);
      setClosed(info);
    };

    const handle = (ev: SessionEvent) => {
      if (disposed || ended) return;
      switch (ev.type) {
        case "detached":
          onDetached?.();
          return;
        case "status":
          live.current = { ...live.current, status: { stage: ev.stage, label: ev.endpoint_label } };
          setStatus(live.current.status);
          break;
        case "host_key_prompt":
          live.current = { ...live.current, hostKey: ev };
          setHostKey(ev);
          break;
        case "secret_prompt":
          live.current = { ...live.current, secret: ev };
          setSecret((prev) => ({ prompt: ev, n: (prev?.n ?? 0) + 1 }));
          break;
        case "closed":
          finish({ reason: ev.reason, exit_status: ev.exit_status });
          break;
      }
      onEventRef.current?.(ev);
    };

    // Aplazado un tick: en desarrollo, StrictMode monta y desmonta el efecto
    // dos veces y así no se abre una conexión real de más.
    const timer = window.setTimeout(() => {
      started = true;
      if (inherited) {
        const id = inherited.sessionId;
        if (id === null) {
          ended = true; // llegó ya cerrada
          return;
        }
        promise = backend.sessionAttach(id, handle).then(() => id);
      } else {
        const { cols, rows } = sizeRef.current?.() ?? { cols: 80, rows: 24 };
        promise = backend.sessionOpen(
          kind === "terminal"
            ? { host_id: hostId, endpoint_id: endpointId, cols, rows }
            : { host_id: hostId, endpoint_id: endpointId, cols, rows, kind },
          handle,
        );
      }
      sessionRef.current = promise;
      promise.catch((e) => {
        if (!disposed) finish({ reason: errorMessage(e), exit_status: null });
      });
    }, 0);

    const closeSession = () => {
      if (promise && !ended) promise.then((id) => backend.sessionClose(id)).catch(ignore);
    };

    cancelRef.current = () => {
      closeSession();
      finish({ reason: t("session.cancelled"), exit_status: null });
    };

    detachRef.current = async () => {
      const over = (): SessionSnapshot => ({
        ...live.current,
        sessionId: null,
        closed: live.current.closed ?? ENDED,
      });
      if (!started) {
        // Aún no se había abierto (o enganchado): quien la reciba hace lo que tocaba aquí.
        window.clearTimeout(timer);
        ended = true;
        return inherited;
      }
      if (!promise || ended) return over();
      let id: Id;
      try {
        id = await promise;
      } catch {
        return over();
      }
      if (ended) return over();
      // El núcleo cierra el flujo de esta ventana con `detached`: lo que llegue antes
      // se procesa aquí y lo de después espera a la ventana que reciba la sesión.
      const released = await new Promise<boolean>((resolve) => {
        onDetached = () => resolve(true);
        backend.sessionDetach(id).then(
          (found) => {
            if (!found) resolve(false);
          },
          () => resolve(false),
        );
      });
      onDetached = null;
      if (!released) {
        finish(ENDED); // terminó justo antes
        return over();
      }
      ended = true;
      if (sessionRef.current === promise) sessionRef.current = null;
      return { ...live.current, sessionId: id };
    };

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      closeSession();
      ended = true;
      if (sessionRef.current === promise) sessionRef.current = null;
      cancelRef.current = ignore;
    };
  }, [attempt, hostId, endpointId, kind]);

  const answerHostKey = useCallback((accept: boolean) => {
    live.current = { ...live.current, hostKey: null };
    setHostKey(null);
    sessionRef.current?.then((id) => backend.sessionAnswerHostKey(id, accept)).catch(ignore);
  }, []);

  const answerSecret = useCallback((value: string | null, remember: boolean) => {
    live.current = { ...live.current, secret: null };
    setSecret(null);
    sessionRef.current
      ?.then((id) => backend.sessionAnswerSecret(id, value, remember))
      .catch(ignore);
  }, []);

  const cancel = useCallback(() => cancelRef.current(), []);
  const reconnect = useCallback(() => setAttempt((n) => n + 1), []);
  /**
   * Suelta la sesión sin cerrarla, para que la continúe otra ventana. Devuelve su
   * instantánea, o null si no había llegado a abrirse. Después, este panel ya no
   * la controla: solo queda desmontarlo.
   */
  const detach = useCallback(() => detachRef.current(), []);

  return {
    /** Promesa del id de la sesión viva, o null. */
    sessionRef,
    status,
    closed,
    hostKey,
    secret,
    connected,
    tabState,
    answerHostKey,
    answerSecret,
    cancel,
    reconnect,
    detach,
  };
}
