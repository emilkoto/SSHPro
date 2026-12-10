import { createContext, useContext, useEffect, useId, useRef, type ReactNode } from "react";
import { t } from "../i18n";

type Props = {
  title: string;
  /** Escape o clic en el fondo. */
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** "pane": cubre solo el contenedor posicionado más cercano (p. ej. una pestaña). */
  scope?: "window" | "pane";
  tone?: "default" | "danger";
  width?: number;
  icon?: ReactNode;
  /**
   * false: el diálogo no toma el foco ni atiende teclas sueltas (diálogo de un
   * panel que no es el activo). Toma el foco en cuanto pasa a true.
   */
  active?: boolean;
  /** false: Escape no cierra; lo gestiona el contenido (p. ej. un editor con su propia búsqueda). */
  escape?: boolean;
  /** Clase extra para la caja del diálogo. */
  className?: string;
};

/**
 * true: el primer `Modal` de dentro se pinta en línea, como una sección de la página que
 * lo contiene (Ajustes), en vez de como diálogo. Los que abra él sí son diálogos.
 */
export const ModalEmbed = createContext(false);

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Modal({
  title,
  onClose,
  children,
  footer,
  scope = "window",
  tone = "default",
  width = 460,
  icon,
  active = true,
  escape = true,
  className,
}: Props) {
  const embedded = useContext(ModalEmbed);
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();

  const previousRef = useRef<HTMLElement | null>(null);
  const tookFocusRef = useRef(false);

  useEffect(() => {
    const root = ref.current;
    if (embedded || !active || !root || root.contains(document.activeElement)) return;
    if (!tookFocusRef.current) previousRef.current = document.activeElement as HTMLElement | null;
    tookFocusRef.current = true;
    const target =
      root.querySelector<HTMLElement>("[data-autofocus]") ??
      root.querySelector<HTMLElement>("input, select, textarea") ??
      root.querySelector<HTMLElement>(FOCUSABLE);
    target?.focus();
  }, [active]);

  // Al cerrarse devuelve el foco, solo si este diálogo lo había tomado.
  useEffect(
    () => () => {
      if (tookFocusRef.current) previousRef.current?.focus?.();
    },
    [],
  );
  // (En línea no toma el foco ni atiende teclas: eso es cosa de la página.)

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // Escucha en el documento: el foco puede haberse perdido (p. ej. al desaparecer
  // el botón enfocado) y el diálogo debe seguir respondiendo a Escape y Tab.
  useEffect(() => {
    if (embedded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const root = ref.current;
      if (!root) return;
      const focused = document.activeElement;
      const inside = root.contains(focused);
      if (!inside) {
        const orphan = !focused || focused === document.body;
        // Un diálogo de pestaña cede ante uno de ventana abierto encima.
        const shadowed =
          scope === "pane" && document.querySelector(".modal-backdrop--window") !== null;
        if (!orphan || shadowed || !active) return;
      }
      if (e.key === "Escape") {
        if (!escape) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (!inside) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && focused === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && focused === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [embedded, scope, active, escape]);

  if (embedded) {
    return (
      <ModalEmbed.Provider value={false}>
        <section ref={ref} className="embed" aria-labelledby={titleId}>
          <h2 id={titleId} className="embed__title">
            {title}
          </h2>
          <div className="embed__body">{children}</div>
          {footer && <footer className="embed__footer">{footer}</footer>}
        </section>
      </ModalEmbed.Provider>
    );
  }

  return (
    <div
      className={`modal-backdrop modal-backdrop--${scope}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={ref}
        className={`modal modal--${tone}${className ? ` ${className}` : ""}`}
        style={{ width: `min(${width}px, 100%)` }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="modal__header">
          {icon && <span className="modal__icon">{icon}</span>}
          <h2 id={titleId}>{title}</h2>
        </header>
        <div className="modal__body">{children}</div>
        {footer && <footer className="modal__footer">{footer}</footer>}
      </div>
    </div>
  );
}

type ConfirmProps = {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
};

export function ConfirmDialog({ title, message, confirmLabel, onConfirm, onCancel }: ConfirmProps) {
  return (
    <Modal
      title={title}
      onClose={onCancel}
      width={400}
      footer={
        <>
          <button className="btn" onClick={onCancel} data-autofocus>
            {t("common.cancel")}
          </button>
          <button className="btn btn--danger" onClick={onConfirm}>
            {confirmLabel}
          </button>
        </>
      }
    >
      <p className="modal__text">{message}</p>
    </Modal>
  );
}
