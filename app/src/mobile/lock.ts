// Bloqueo de la app con la biometría del sistema (Face ID, Touch ID, huella) o, si falla,
// con el código del dispositivo. Es una puerta de la interfaz: las claves siguen
// protegidas por el llavero del sistema, que ya exige el dispositivo desbloqueado.
import { insideTauri } from "../ipc";
import { t } from "../i18n";

/** El dispositivo puede pedir biometría o código. Fuera de la app (navegador), no. */
export async function lockAvailable(): Promise<boolean> {
  if (!insideTauri) return false;
  try {
    const { checkStatus } = await import("@tauri-apps/plugin-biometric");
    return (await checkStatus()).isAvailable;
  } catch {
    return false;
  }
}

/** Pide desbloquear; false si el usuario cancela o no se le reconoce. */
export async function unlock(): Promise<boolean> {
  try {
    const { authenticate } = await import("@tauri-apps/plugin-biometric");
    await authenticate(t("mobile.lock.reason"), { allowDeviceCredential: true });
    return true;
  } catch {
    return false;
  }
}
