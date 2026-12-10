import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import { IconCheck, IconCopy } from "../icons";

type Props = {
  value: string;
  label: string;
  /** Letra pequeña y como mucho dos líneas a la vista (se copia el valor entero). */
  compact?: boolean;
};

/** Valor en monoespaciado, seleccionable, con botón de copiar. */
export function CopyField({ value, label, compact = false }: Props) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const valueRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2500);
    return () => window.clearTimeout(timer);
  }, [state]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      // Sin permiso de portapapeles: se selecciona el texto y se copia la selección.
      const selection = window.getSelection();
      if (valueRef.current && selection) {
        selection.selectAllChildren(valueRef.current);
        if (document.execCommand("copy")) {
          setState("copied");
          return;
        }
      }
      setState("failed");
    }
  };

  return (
    <div className={`copy-field${compact ? " copy-field--compact" : ""}`}>
      <code ref={valueRef} className="copy-field__value mono" aria-label={label}>
        {value}
      </code>
      <button type="button" className="btn btn--sm" onClick={() => void copy()}>
        {state === "copied" ? <IconCheck /> : <IconCopy />}
        {state === "copied" ? t("copy.copied") : t("common.copy")}
      </button>
      {state === "failed" && (
        <span className="form-error copy-field__error" role="alert">
          {t("copy.failed")}
        </span>
      )}
    </div>
  );
}
