// Ajustes propios del teléfono: terminal (tema, letra, cursor, teclas rápidas) y
// generales (idioma, bloqueo).
import { useEffect, useState, type ReactNode } from "react";
import {
  LANGUAGE_PREFERENCES,
  setLanguagePreference,
  t,
  useLanguagePreference,
  type LanguagePreference,
} from "../i18n";
import {
  DEFAULT_QUICK_KEYS,
  FONT_SIZE,
  updateSettings,
  useSettings,
  type CursorStyle,
} from "../settings";
import { TERMINAL_THEMES } from "../terminalThemes";
import { lockAvailable } from "./lock";

function Field({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="m-field">
      <div className="m-field__row">
        <span className="m-field__title">{title}</span>
        {children}
      </div>
      {hint && <p className="m-field__hint">{hint}</p>}
    </div>
  );
}

function Toggle({
  checked,
  label,
  disabled,
  onChange,
}: {
  checked: boolean;
  label: string;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`m-switch${checked ? " is-on" : ""}`}
      onClick={() => onChange(!checked)}
    />
  );
}

export function TerminalSettings() {
  const settings = useSettings();
  const setSize = (size: number) =>
    updateSettings({ fontSize: Math.min(FONT_SIZE.max, Math.max(FONT_SIZE.min, size)) });

  return (
    <>
      <Field title={t("settings.theme")}>
        <select
          className="select"
          aria-label={t("settings.theme")}
          value={settings.terminalTheme}
          onChange={(e) => updateSettings({ terminalTheme: e.target.value })}
        >
          {TERMINAL_THEMES.map((theme) => (
            <option key={theme.id} value={theme.id}>
              {theme.name}
            </option>
          ))}
        </select>
      </Field>
      <Field title={t("settings.fontSize")}>
        <span className="m-stepper">
          <button
            className="btn"
            aria-label={t("settings.fontSize.smaller")}
            disabled={settings.fontSize <= FONT_SIZE.min}
            onClick={() => setSize(settings.fontSize - 1)}
          >
            −
          </button>
          <span className="m-stepper__value">
            {t("settings.fontSize.value", { size: settings.fontSize })}
          </span>
          <button
            className="btn"
            aria-label={t("settings.fontSize.larger")}
            disabled={settings.fontSize >= FONT_SIZE.max}
            onClick={() => setSize(settings.fontSize + 1)}
          >
            +
          </button>
        </span>
      </Field>
      <Field title={t("settings.cursor")}>
        <select
          className="select"
          aria-label={t("settings.cursor")}
          value={settings.cursorStyle}
          onChange={(e) => updateSettings({ cursorStyle: e.target.value as CursorStyle })}
        >
          <option value="block">{t("settings.cursor.block")}</option>
          <option value="bar">{t("settings.cursor.bar")}</option>
          <option value="underline">{t("settings.cursor.underline")}</option>
        </select>
      </Field>
      <Field title={t("settings.cursorBlink")}>
        <Toggle
          checked={settings.cursorBlink}
          label={t("settings.cursorBlink")}
          onChange={(cursorBlink) => updateSettings({ cursorBlink })}
        />
      </Field>
      <div className="m-field">
        <label className="m-field__title" htmlFor="m-quick-keys">
          {t("mobile.quickKeys")}
        </label>
        <input
          id="m-quick-keys"
          className="input mono"
          value={settings.quickKeys}
          placeholder={DEFAULT_QUICK_KEYS}
          autoCapitalize="characters"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => updateSettings({ quickKeys: e.target.value.toUpperCase() })}
        />
        <p className="m-field__hint">{t("mobile.quickKeys.hint")}</p>
      </div>
    </>
  );
}

const preferenceLabel = (preference: LanguagePreference): string =>
  preference === "system" ? t("language.system") : preference === "es" ? "Español" : "English";

export function GeneralSettings() {
  const settings = useSettings();
  const preference = useLanguagePreference();
  const [canLock, setCanLock] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    void lockAvailable().then((available) => {
      if (!cancelled) setCanLock(available);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <>
      <Field title={t("language.label")}>
        <select
          className="select"
          aria-label={t("language.label")}
          value={preference}
          onChange={(e) => setLanguagePreference(e.target.value as LanguagePreference)}
        >
          {LANGUAGE_PREFERENCES.map((option) => (
            <option key={option} value={option}>
              {preferenceLabel(option)}
            </option>
          ))}
        </select>
      </Field>
      <Field
        title={t("mobile.lock.setting")}
        hint={canLock === false ? t("mobile.lock.unavailable") : t("mobile.lock.hint")}
      >
        <Toggle
          checked={settings.lockEnabled && canLock !== false}
          label={t("mobile.lock.setting")}
          disabled={canLock !== true}
          onChange={(lockEnabled) => updateSettings({ lockEnabled })}
        />
      </Field>
      <Field title={t("settings.confirmClose")} hint={t("settings.confirmClose.hint")}>
        <Toggle
          checked={settings.confirmClose}
          label={t("settings.confirmClose")}
          onChange={(confirmClose) => updateSettings({ confirmClose })}
        />
      </Field>
    </>
  );
}
