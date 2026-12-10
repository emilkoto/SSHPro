import type { Terminal } from "@xterm/xterm";

const DEL = "\x7f";

/**
 * El teclado en pantalla de Android, traducido a lo que espera un terminal.
 *
 * Los teclados de Android no mandan teclas: «componen» la palabra en curso y la
 * van reescribiendo entera (para subrayarla y ofrecer sugerencias), y xterm, que
 * deduce lo tecleado comparando su campo de texto, pierde espacios y repite
 * letras. Aquí se intercepta esa composición antes de que llegue a xterm y se
 * envía al terminal solo la diferencia: lo nuevo o, si la palabra cambió
 * —una sugerencia, un borrado—, los retrocesos que hacen falta y el texto que
 * la sustituye. Así cada letra llega al servidor en cuanto se pulsa.
 *
 * Las teclas de verdad (Intro, retroceso con el campo vacío, un teclado físico)
 * no pasan por aquí: las sigue tratando xterm.
 */
export function attachAndroidInput(term: Terminal): { reset: () => void; detach: () => void } {
  const root = term.element;
  const field = term.textarea;
  if (!root || !field) return { reset: () => {}, detach: () => {} };

  /** Texto de la composición en curso que el terminal ya tiene. */
  let sent: string[] = [];

  const emit = (data: string) => {
    if (data) term.input(data, true);
  };

  /** Deja en el terminal `text` donde antes estaba `sent`. */
  const replace = (text: string) => {
    const next = Array.from(text);
    let same = 0;
    while (same < sent.length && same < next.length && sent[same] === next[same]) same++;
    emit(DEL.repeat(sent.length - same) + next.slice(same).join(""));
    sent = next;
  };

  /** Fin de la palabra: lo enviado ya es definitivo y el campo vuelve a estar vacío. */
  const settle = () => {
    sent = [];
    // Vacío, el teclado manda el retroceso como una tecla de verdad.
    field.value = "";
  };

  const onInput = (event: Event) => {
    event.stopPropagation();
    const { inputType, data, isComposing } = event as InputEvent;
    if (isComposing || inputType === "insertCompositionText") {
      replace(data ?? "");
      return;
    }
    if (inputType === "insertLineBreak" || inputType === "insertParagraph") emit("\r");
    else if (inputType === "deleteContentBackward") emit(DEL);
    else if (inputType.startsWith("insert")) emit(data ?? "");
    settle();
  };

  const onCompositionStart = (event: Event) => {
    event.stopPropagation();
    sent = [];
  };
  const onCompositionUpdate = (event: Event) => event.stopPropagation();
  const onCompositionEnd = (event: Event) => {
    event.stopPropagation();
    // El texto final puede no ser el último compuesto (una sugerencia elegida).
    replace((event as CompositionEvent).data ?? "");
    settle();
  };

  /**
   * Una tecla que no es texto (Intro, una flecha, las de la barra) da por
   * terminada la palabra: lo siguiente que se escriba es otra.
   */
  const reset = () => {
    if (sent.length > 0 || field.value) settle();
  };

  /** 229: «tecla» sin tecla, el aviso de que el teclado está componiendo. */
  const onKeyDown = (event: Event) => {
    if ((event as KeyboardEvent).keyCode === 229) event.stopPropagation();
    else reset();
  };

  const listeners: [string, (event: Event) => void][] = [
    ["input", onInput],
    ["compositionstart", onCompositionStart],
    ["compositionupdate", onCompositionUpdate],
    ["compositionend", onCompositionEnd],
    ["keydown", onKeyDown],
  ];
  // En captura y desde el contenedor: antes que los oyentes del propio xterm.
  for (const [type, listener] of listeners) root.addEventListener(type, listener, true);
  return {
    reset,
    detach: () => {
      for (const [type, listener] of listeners) root.removeEventListener(type, listener, true);
    },
  };
}
