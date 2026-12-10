import { useState, type MouseEvent } from "react";
import {
  LANGUAGE_PREFERENCES,
  setLanguagePreference,
  t,
  useLanguagePreference,
  type LanguagePreference,
} from "../i18n";
import { IconCheck, IconGlobe } from "../icons";
import { ContextMenu, type MenuState } from "./ContextMenu";

/** Cada idioma en su propio nombre, para reconocerlo sea cual sea el idioma activo. */
const preferenceLabel = (preference: LanguagePreference): string =>
  preference === "system" ? t("language.system") : preference === "es" ? "Español" : "English";

/** Ajuste de idioma de la barra lateral: Sistema, Español o English. Se aplica al momento. */
export function LanguageSwitcher() {
  const preference = useLanguagePreference();
  const [menu, setMenu] = useState<MenuState | null>(null);

  const open = (e: MouseEvent) => {
    const r = e.currentTarget.getBoundingClientRect();
    setMenu({
      x: r.left + 8,
      // Encima de la fila: está al pie de la barra lateral.
      y: r.top - 124,
      items: [
        { kind: "heading", label: "Idioma / Language" },
        ...LANGUAGE_PREFERENCES.map((option) => ({
          label: preferenceLabel(option),
          icon: option === preference ? <IconCheck /> : undefined,
          onSelect: () => setLanguagePreference(option),
        })),
      ],
    });
  };

  return (
    <>
      <button
        className="sidebar__keys"
        aria-haspopup="menu"
        title={`${t("language.title")} · Idioma / Language`}
        onClick={open}
      >
        <IconGlobe />
        <span>{t("language.label")}</span>
        <span className="sidebar__value">{preferenceLabel(preference)}</span>
      </button>
      {menu && <ContextMenu menu={menu} onClose={() => setMenu(null)} />}
    </>
  );
}

/** El mismo ajuste, para la página de ajustes: las tres opciones a la vista. */
export function LanguageSetting() {
  const preference = useLanguagePreference();
  return (
    <div className="segmented" role="group" aria-label={t("language.title")}>
      {LANGUAGE_PREFERENCES.map((option) => (
        <button
          key={option}
          className={option === preference ? "is-active" : ""}
          aria-pressed={option === preference}
          onClick={() => setLanguagePreference(option)}
        >
          {preferenceLabel(option)}
        </button>
      ))}
    </div>
  );
}
