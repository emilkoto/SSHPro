// Tema de la interfaz: oscuro, claro o el del sistema. Se aplica como
// `data-theme` en <html>; los colores de cada uno están en styles.css.
import { getSettings, onSettingsChange } from "./settings";

const systemLight = window.matchMedia("(prefers-color-scheme: light)");

function apply() {
  const preference = getSettings().appTheme;
  const light = preference === "light" || (preference === "system" && systemLight.matches);
  document.documentElement.dataset.theme = light ? "light" : "dark";
}

/** Aplica el tema guardado y lo mantiene al día si cambia el ajuste o el sistema. */
export function initTheme() {
  apply();
  onSettingsChange(apply);
  systemLight.addEventListener("change", apply);
}
