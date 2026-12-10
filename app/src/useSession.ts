// Ciclo de vida de una sesión (terminal o SFTP): conexión, avisos de huella y de
// secreto, cierre y reconexión. Lo comparten TerminalPane y SftpPane.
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

type Options = {
  hostId: Id;
  endpointId: Id | null;
  kind: SessionKind;
  /** Tamaño inicial del terminal (se ignora en SFTP). */
  size?: () => { cols: number; rows: number };
  /** Todos los eventos del intento actual, después de actualizar el estado común. */
  onEvent?: (event: SessionEvent) => void;
  /** Empieza un intento (el primero y cada reconexión): limpiar el estado propio. */
  onAttempt?: () => void;
  onStateChange: (state: TabState) => void;
};

const ignore = () => {};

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

export function useSession({ hostId, endpointId, kind, size, onEvent, onAttempt, onStateChange }: Options) {
  /** Sesión viva del intento actual; null si no hay o ya terminó. */
  const sessionRef = useRef<Promise<Id> | null>(null);
  const cancelRef = useRef<() => void>(ignore);

  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<{ stage: SessionStage; label: string | null } | null>(null);
  const [closed, setClosed] = useState<Closed | null>(null);
  const [hostKey, setHostKey] = useState<HostKeyPromptEvent | null>(null);
  const [secret, setSecret] = useState<{ prompt: SecretPromptEvent; n: number } | null>(null);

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
    let ended = false; // la sesión ya no existe en el núcleo
    let promise: Promise<Id> | null = null;

    setStatus(null);
    setClosed(null);
    setHostKey(null);
    setSecret(null);
    onAttemptRef.current?.();

    const finish = (info: Closed) => {
      if (ended) return;
      ended = true;
      if (sessionRef.current === promise) sessionRef.current = null;
      setHostKey(null);
      setSecret(null);
      setClosed(info);
    };

    const handle = (ev: SessionEvent) => {
      if (disposed || ended) return;
      switch (ev.type) {
        case "status":
          setStatus({ stage: ev.stage, label: ev.endpoint_label });
          break;
        case "host_key_prompt":
          setHostKey(ev);
          break;
        case "secret_prompt":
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
      const { cols, rows } = sizeRef.current?.() ?? { cols: 80, rows: 24 };
      promise = backend.sessionOpen(
        kind === "terminal"
          ? { host_id: hostId, endpoint_id: endpointId, cols, rows }
          : { host_id: hostId, endpoint_id: endpointId, cols, rows, kind },
        handle,
      );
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
    setHostKey(null);
    sessionRef.current?.then((id) => backend.sessionAnswerHostKey(id, accept)).catch(ignore);
  }, []);

  const answerSecret = useCallback((value: string | null, remember: boolean) => {
    setSecret(null);
    sessionRef.current
      ?.then((id) => backend.sessionAnswerSecret(id, value, remember))
      .catch(ignore);
  }, []);

  const cancel = useCallback(() => cancelRef.current(), []);
  const reconnect = useCallback(() => setAttempt((n) => n + 1), []);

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
  };
}
