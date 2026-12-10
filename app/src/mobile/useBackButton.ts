import { useEffect, useRef } from "react";
import { onBackButtonPress } from "@tauri-apps/api/app";

/**
 * El botón (o gesto) «atrás» de Android.
 *
 * Por su cuenta el sistema cierra la app —y con ella sus sesiones—. Al escuchar
 * el botón, la decisión pasa a `onBack`: deshacer un paso o, si no queda
 * ninguno, mandar la app a segundo plano.
 */
export function useBackButton(enabled: boolean, onBack: () => void) {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (!enabled) return;
    const listener = onBackButtonPress(() => onBackRef.current());
    return () => {
      listener.then((l) => l.unregister()).catch(() => {});
    };
  }, [enabled]);
}
