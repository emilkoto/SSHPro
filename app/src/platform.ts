// En qué clase de dispositivo corre la interfaz. El teléfono tiene la suya
// (`mobile/`): sin SFTP, sin divisiones y con una barra de teclas sobre el teclado.

const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;

/** Un iPad se presenta como Mac; lo delata la pantalla táctil. */
const iPadAsMac =
  typeof navigator !== "undefined" && /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;

export const isIos = /iPhone|iPad|iPod/.test(ua) || iPadAsMac;
export const isAndroid = /Android/.test(ua);

/** `?mobile` en la URL fuerza la interfaz de teléfono en el navegador (desarrollo). */
const forced =
  typeof location !== "undefined" && new URLSearchParams(location.search).has("mobile");

export const isMobile = isIos || isAndroid || forced;
