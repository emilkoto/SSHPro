import { useEffect, useRef, useState } from "react";
import { IconCheck, IconCopy } from "../icons";

type Props = { value: string; label: string };

/** Valor en monoespaciado, seleccionable, con botón de copiar. */
export function CopyField({ value, label }: Props) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const valueRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (state === "idle") return;
    const t = window.setTimeout(() => setState("idle"), 2500);
    return () => window.clearTimeout(t);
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
    <div className="copy-field">
      <code ref={valueRef} className="copy-field__value mono" aria-label={label}>
        {value}
      </code>
      <button type="button" className="btn btn--sm" onClick={() => void copy()}>
        {state === "copied" ? <IconCheck /> : <IconCopy />}
        {state === "copied" ? "Copiada" : "Copiar"}
      </button>
      {state === "failed" && (
        <span className="form-error copy-field__error" role="alert">
          No se pudo copiar: el texto queda seleccionado, cópialo a mano.
        </span>
      )}
    </div>
  );
}
