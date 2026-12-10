import type { Section } from "../types";

// Interfaz de teléfono: barra de teclas, lista de hosts, sesiones y bloqueo.
export const mobile = {
  // Barra de teclas
  "keybar.aria": "Teclas del terminal",
  "keybar.page": "Cambiar de fila de teclas",
  "keybar.keyboard": "Mostrar u ocultar el teclado",
  "keybar.left": "Flecha izquierda",
  "keybar.down": "Flecha abajo",
  "keybar.up": "Flecha arriba",
  "keybar.right": "Flecha derecha",
  "keybar.home": "Inicio",
  "keybar.end": "Fin",
  "keybar.pgup": "RePág",
  "keybar.pgupAria": "Retroceder página",
  "keybar.pgdn": "AvPág",
  "keybar.pgdnAria": "Avanzar página",
  "keybar.del": "Supr",
  "keybar.delAria": "Suprimir",

  // Terminal
  "mobile.pasteFailed": "No se pudo leer el portapapeles.",
  "mobile.copied": "Copiado.",
  "mobile.sessionsNotice": { one: "{count} sesión SSH conectada", other: "{count} sesiones SSH conectadas" },
  "mobile.selectText": "Seleccionar texto",
  "mobile.copyAll": "Copiar todo",

  // Hosts y sesiones
  "mobile.search": "Buscar hosts",
  "mobile.sessions": "Sesiones abiertas",
  "mobile.noMatches": "Ningún host coincide con la búsqueda.",
  "mobile.connect": "Conectar",
  "mobile.connectVia": "Conectar por {label}",
  "mobile.edit": "Editar",
  "mobile.duplicate": "Duplicar",
  "mobile.newCategory": "Nueva categoría",
  "mobile.add": "Añadir",
  "mobile.hostActions": "Acciones de {name}",
  "mobile.categoryActions": "Acciones de la categoría {name}",
  "mobile.closeSession": "Cerrar la conexión con {title}",
  "mobile.close.title": "Cerrar la conexión",
  "mobile.close.message": "«{title}» está conectada. Al cerrarla se corta la sesión.",
  "mobile.showSessions": "Sesiones abiertas: {count}",
  "mobile.readonly": "Solo lectura",

  // Ajustes
  "mobile.quickKeys": "Combinaciones Ctrl rápidas",
  "mobile.quickKeys.hint":
    "Letras de la segunda fila de la barra de teclas, separadas por espacios (C = Ctrl+C).",
  "mobile.lock.setting": "Bloqueo con Face ID o huella",
  "mobile.lock.hint": "Pide desbloquear al abrir la app y al volver a ella tras un rato.",
  "mobile.lock.unavailable": "Este dispositivo no tiene Face ID, huella ni código configurados.",
  "mobile.lock.title": "SSHPro está bloqueado",
  "mobile.lock.unlock": "Desbloquear",
  "mobile.lock.reason": "Desbloquea SSHPro",
} as const satisfies Section;
