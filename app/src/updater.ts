// Actualizaciones de la app (docs/ipc.md, «Actualizaciones de la app»): comprobación automática
// al arrancar y cada 6 horas, comprobación manual e instalación con su avance.
import { useCallback, useEffect, useRef, useState } from "react";
import { backend, errorMessage, type UpdateInfo } from "./ipc";

/** Primera comprobación, unos segundos después de arrancar. */
const FIRST_CHECK_MS = 5_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
/** Lo que dura a la vista «Estás al día» tras una comprobación manual. */
const UP_TO_DATE_MS = 8_000;

export type UpdateInstall =
  | { phase: "idle" }
  /** `started`: ya llegó algún evento de avance. `total` null = tamaño desconocido. */
  | { phase: "downloading"; started: boolean; downloaded: number; total: number | null }
  | { phase: "installing" }
  /** La instalación terminó sin que la app se reiniciara sola. */
  | { phase: "restart" }
  | { phase: "error"; message: string };

/** Resultado de «Buscar actualizaciones» (si encuentra una versión, lo que se ve es el aviso). */
export type ManualCheck =
  | null
  | { state: "checking" }
  | { state: "upToDate" }
  | { state: "error"; message: string };

export type Updater = {
  /** Versión disponible según la última comprobación. */
  info: UpdateInfo | null;
  /** Hay que mostrar el aviso: hay versión nueva y no se ha pospuesto (o se está instalando). */
  visible: boolean;
  install: UpdateInstall;
  manual: ManualCheck;
  /** Comprobación manual: muestra «Buscando…» y el resultado, también si es un error. */
  check: () => void;
  /** Descarga, instala y reinicia. Quien llama avisa antes si hay sesiones abiertas. */
  start: () => void;
  /** «Más tarde»: oculta el aviso hasta que otra comprobación vuelva a encontrar la versión. */
  dismiss: () => void;
};

export function useUpdater(): Updater {
  const [info, setInfo] = useState<UpdateInfo | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [install, setInstall] = useState<UpdateInstall>({ phase: "idle" });
  const [manual, setManual] = useState<ManualCheck>(null);
  const installing = useRef(false);
  const checking = useRef(false);

  const run = useCallback(async (isManual: boolean) => {
    if (installing.current || checking.current) return;
    checking.current = true;
    if (isManual) setManual({ state: "checking" });
    try {
      const found = await backend.updateCheck();
      if (installing.current) return;
      setInfo(found);
      if (found) setDismissed(false);
      if (isManual) setManual(found ? null : { state: "upToDate" });
    } catch (e) {
      // Las comprobaciones automáticas fallan en silencio (sin red, servidor caído…).
      if (isManual) setManual({ state: "error", message: errorMessage(e) });
    } finally {
      checking.current = false;
    }
  }, []);

  useEffect(() => {
    const first = window.setTimeout(() => void run(false), FIRST_CHECK_MS);
    const every = window.setInterval(() => void run(false), CHECK_EVERY_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(every);
    };
  }, [run]);

  const upToDate = manual?.state === "upToDate";
  useEffect(() => {
    if (!upToDate) return;
    const timer = window.setTimeout(() => setManual(null), UP_TO_DATE_MS);
    return () => window.clearTimeout(timer);
  }, [upToDate]);

  const start = useCallback(() => {
    if (installing.current) return;
    installing.current = true;
    setDismissed(false);
    setInstall({ phase: "downloading", started: false, downloaded: 0, total: null });
    backend
      .updateInstall((event) =>
        setInstall(
          event.type === "progress"
            ? { phase: "downloading", started: true, downloaded: event.downloaded, total: event.total }
            : { phase: "installing" },
        ),
      )
      .then(
        // El núcleo real reinicia la app y esto no llega a ejecutarse.
        () => setInstall({ phase: "restart" }),
        (e) => setInstall({ phase: "error", message: errorMessage(e) }),
      )
      .finally(() => {
        installing.current = false;
      });
  }, []);

  const dismiss = useCallback(() => {
    if (installing.current) return;
    setDismissed(true);
    setInstall({ phase: "idle" });
  }, []);

  return {
    info,
    visible: info !== null && (!dismissed || install.phase !== "idle"),
    install,
    manual,
    check: useCallback(() => void run(true), [run]),
    start,
    dismiss,
  };
}
