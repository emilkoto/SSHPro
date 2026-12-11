// Página de ajustes: ocupa la ventana, con las secciones a la izquierda.
// "Claves SSH" y "Cuenta" son los mismos diálogos de siempre, pintados en línea.
import { useEffect, type ReactNode } from "react";
import { getLanguage, t, tRich, type PlainKey } from "../i18n";
import {
  IconClose,
  IconKey,
  IconKeyboard,
  IconSettings,
  IconTerminal,
  IconUser,
} from "../icons";
import {
  APP_THEMES,
  DEFAULT_SETTINGS,
  FONT_SIZE,
  SCROLLBACK_CHOICES,
  TERMINAL_FONTS,
  fontStack,
  resetSettings,
  updateSettings,
  useSettings,
  type CursorStyle,
} from "../settings";
import { isMac, SHORTCUT_LABEL } from "../shortcuts";
import { TERMINAL_THEMES, terminalTheme, type TerminalTheme } from "../terminalThemes";
import { LanguageSetting } from "./LanguageSwitcher";
import { ModalEmbed } from "./Modal";

export type SettingsSection = "general" | "terminal" | "shortcuts" | "keys" | "account";

type Props = {
  section: SettingsSection;
  onSection: (section: SettingsSection) => void;
  onClose: () => void;
  /** Los diálogos de claves y de cuenta, ya montados con sus datos. */
  keys: ReactNode;
  account: ReactNode;
  /** "SSHPro 0.1.0 · núcleo 0.1.0". */
  about: string;
  /** Exportar e importar la bóveda. */
  onOpenBackup: () => void;
};

const SECTIONS: { id: SettingsSection; label: PlainKey; icon: ReactNode }[] = [
  { id: "general", label: "settings.general", icon: <IconSettings /> },
  { id: "terminal", label: "settings.terminal", icon: <IconTerminal /> },
  { id: "shortcuts", label: "settings.shortcuts", icon: <IconKeyboard /> },
  { id: "keys", label: "settings.keys", icon: <IconKey /> },
  { id: "account", label: "settings.account", icon: <IconUser /> },
];

const CURSORS: { id: CursorStyle; label: PlainKey }[] = [
  { id: "block", label: "settings.cursor.block" },
  { id: "bar", label: "settings.cursor.bar" },
  { id: "underline", label: "settings.cursor.underline" },
];

const PLATFORM = isMac ? "macOS" : "Windows / Linux";

/** Los atajos del sistema en el que corre la app. Una combinación vacía no existe en él. */
const shortcutList = (): { group: PlainKey; items: { label: PlainKey; keys: string[] }[] }[] => {
  const arrows = t("shortcuts.arrows");
  return [
    {
      group: "shortcuts.group.tabs",
      items: [
        { label: "shortcuts.newTab", keys: [SHORTCUT_LABEL.newTab] },
        { label: "shortcuts.newWindow", keys: [SHORTCUT_LABEL.newWindow] },
        { label: "shortcuts.closeTab", keys: [SHORTCUT_LABEL.closeTab] },
        { label: "shortcuts.closeWindow", keys: isMac ? ["⇧⌘W"] : [] },
        { label: "shortcuts.nextTab", keys: isMac ? ["⇧⌘]", "⌃Tab"] : ["Ctrl+Tab"] },
        { label: "shortcuts.prevTab", keys: isMac ? ["⇧⌘[", "⌃⇧Tab"] : ["Ctrl+Shift+Tab"] },
        { label: "shortcuts.selectTab", keys: [isMac ? "⌘1 … ⌘9" : "Alt+1 … Alt+9"] },
      ],
    },
    {
      group: "shortcuts.group.split",
      items: [
        { label: "shortcuts.splitRight", keys: [SHORTCUT_LABEL.splitRight] },
        { label: "shortcuts.splitDown", keys: [SHORTCUT_LABEL.splitDown] },
        { label: "shortcuts.focus", keys: [isMac ? `⌥⌘ + ${arrows}` : `Ctrl+Alt + ${arrows}`] },
      ],
    },
    {
      group: "shortcuts.group.terminal",
      items: [
        { label: "shortcuts.copy", keys: [SHORTCUT_LABEL.copy] },
        { label: "shortcuts.paste", keys: [SHORTCUT_LABEL.paste] },
        { label: "shortcuts.selectAll", keys: [SHORTCUT_LABEL.selectAll] },
        { label: "shortcuts.clear", keys: SHORTCUT_LABEL.clear ? [SHORTCUT_LABEL.clear] : [] },
      ],
    },
    {
      group: "shortcuts.group.app",
      items: [
        { label: "shortcuts.sidebar", keys: [SHORTCUT_LABEL.sidebar] },
        { label: "shortcuts.settings", keys: [SHORTCUT_LABEL.settings] },
      ],
    },
  ];
};

function Row({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div className="setting">
      <div className="setting__text">
        <div className="setting__title">{title}</div>
        {hint && <div className="setting__hint">{hint}</div>}
      </div>
      <div className="setting__control">{children}</div>
    </div>
  );
}

function Switch({
  checked,
  label,
  onChange,
}: {
  checked: boolean;
  label: string;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch${checked ? " is-on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="switch__knob" />
    </button>
  );
}

/** Un terminal en miniatura con los colores del tema. */
function ThemeCard({
  theme,
  selected,
  font,
  onSelect,
}: {
  theme: TerminalTheme;
  selected: boolean;
  font: string;
  onSelect: () => void;
}) {
  const c = theme.colors;
  return (
    <button
      className={`theme-card${selected ? " is-selected" : ""}`}
      aria-pressed={selected}
      onClick={onSelect}
    >
      <span
        className="theme-card__screen"
        style={{ background: c.background, color: c.foreground, fontFamily: font }}
        aria-hidden="true"
      >
        <span>
          <span style={{ color: c.green }}>deploy@web</span>
          <span style={{ color: c.blue }}>:~</span>$ ls
        </span>
        <span>
          <span style={{ color: c.blue }}>logs</span> <span style={{ color: c.cyan }}>www</span>{" "}
          <span style={{ color: c.yellow }}>notes.txt</span>
        </span>
        <span>
          <span style={{ color: c.red }}>error</span>{" "}
          <span style={{ color: c.magenta }}>warn</span>{" "}
          <span className="theme-card__cursor" style={{ background: c.cursor }} />
        </span>
      </span>
      <span className="theme-card__name">
        {theme.id === "light" ? t("settings.theme.light") : theme.name}
      </span>
    </button>
  );
}

export function Settings({ section, onSection, onClose, keys, account, about, onOpenBackup }: Props) {
  const settings = useSettings();

  // Escape cierra la página, salvo que lo haya atendido algo de dentro (un diálogo, un campo).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector(".modal-backdrop")) return; // hay un diálogo encima
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const theme = terminalTheme(settings.terminalTheme);
  const font = fontStack(settings.terminalFont);

  return (
    // `modal-backdrop--window` solo marca que hay algo cubriendo la ventana: los atajos
    // de pestañas y el foco de los terminales lo respetan.
    <div className="settings modal-backdrop--window" role="dialog" aria-label={t("settings.title")}>
      <aside className="settings__nav">
        <h1 className="settings__heading">{t("settings.title")}</h1>
        <nav aria-label={t("settings.sections")}>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              className={`settings__link${section === s.id ? " is-active" : ""}`}
              aria-current={section === s.id ? "page" : undefined}
              onClick={() => onSection(s.id)}
            >
              {s.icon}
              {t(s.label)}
            </button>
          ))}
        </nav>
        <div className="settings__about">{about}</div>
      </aside>

      <main className="settings__main">
        <button
          className="icon-btn settings__close"
          title={t("settings.closeHint")}
          aria-label={t("settings.close")}
          onClick={onClose}
        >
          <IconClose />
        </button>

        <div className="settings__content">
          {section === "general" && (
            <>
              <h2 className="settings__title">{t("settings.general")}</h2>
              <div className="settings__group">
                <Row title={t("language.label")} hint={t("settings.language.hint")}>
                  <LanguageSetting />
                </Row>
                <Row title={t("settings.appTheme")} hint={t("settings.appTheme.hint")}>
                  <div className="segmented" role="group" aria-label={t("settings.appTheme")}>
                    {APP_THEMES.map((option) => (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={settings.appTheme === option}
                        className={settings.appTheme === option ? "is-active" : ""}
                        onClick={() => updateSettings({ appTheme: option })}
                      >
                        {t(`settings.appTheme.${option}`)}
                      </button>
                    ))}
                  </div>
                </Row>
              </div>
              <div className="settings__group">
                <Row title={t("settings.confirmClose")} hint={t("settings.confirmClose.hint")}>
                  <Switch
                    checked={settings.confirmClose}
                    label={t("settings.confirmClose")}
                    onChange={(confirmClose) => updateSettings({ confirmClose })}
                  />
                </Row>
                <Row title={t("settings.sidebar")} hint={t("settings.sidebar.hint")}>
                  <Switch
                    checked={settings.sidebarCollapsed}
                    label={t("settings.sidebar")}
                    onChange={(sidebarCollapsed) => updateSettings({ sidebarCollapsed })}
                  />
                </Row>
              </div>
              <div className="settings__group">
                <Row title={t("settings.backup")} hint={t("sidebar.backupTitle")}>
                  <button className="btn" onClick={onOpenBackup}>
                    {t("settings.backup.button")}
                  </button>
                </Row>
                <Row title={t("settings.reset")} hint={t("settings.reset.hint")}>
                  <button className="btn" onClick={resetSettings}>
                    {t("settings.reset.button")}
                  </button>
                </Row>
              </div>
            </>
          )}

          {section === "terminal" && (
            <>
              <h2 className="settings__title">{t("settings.terminal")}</h2>
              <h3 className="settings__subtitle">{t("settings.theme")}</h3>
              <div className="theme-grid">
                {TERMINAL_THEMES.map((t) => (
                  <ThemeCard
                    key={t.id}
                    theme={t}
                    font={font}
                    selected={t.id === theme.id}
                    onSelect={() => updateSettings({ terminalTheme: t.id })}
                  />
                ))}
              </div>

              <h3 className="settings__subtitle">{t("settings.text")}</h3>
              <div className="settings__group">
                <Row title={t("settings.font")} hint={t("settings.font.hint")}>
                  <select
                    className="select"
                    aria-label={t("settings.font")}
                    value={settings.terminalFont}
                    onChange={(e) => updateSettings({ terminalFont: e.target.value })}
                  >
                    {TERMINAL_FONTS.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.id === "system" ? t("settings.font.system") : f.label}
                      </option>
                    ))}
                  </select>
                </Row>
                <Row title={t("settings.fontSize")}>
                  <div className="stepper">
                    <button
                      className="btn btn--sm"
                      aria-label={t("settings.fontSize.smaller")}
                      disabled={settings.fontSize <= FONT_SIZE.min}
                      onClick={() => updateSettings({ fontSize: settings.fontSize - 1 })}
                    >
                      −
                    </button>
                    <span className="stepper__value" aria-live="polite">
                      {t("settings.fontSize.value", { size: settings.fontSize })}
                    </span>
                    <button
                      className="btn btn--sm"
                      aria-label={t("settings.fontSize.larger")}
                      disabled={settings.fontSize >= FONT_SIZE.max}
                      onClick={() => updateSettings({ fontSize: settings.fontSize + 1 })}
                    >
                      +
                    </button>
                    {settings.fontSize !== DEFAULT_SETTINGS.fontSize && (
                      <button
                        className="btn btn--sm btn--ghost"
                        onClick={() => updateSettings({ fontSize: DEFAULT_SETTINGS.fontSize })}
                      >
                        {t("settings.fontSize.value", { size: DEFAULT_SETTINGS.fontSize })}
                      </button>
                    )}
                  </div>
                </Row>
                <Row title={t("settings.cursor")}>
                  <div className="segmented" role="group" aria-label={t("settings.cursor")}>
                    {CURSORS.map((c) => (
                      <button
                        key={c.id}
                        className={settings.cursorStyle === c.id ? "is-active" : ""}
                        aria-pressed={settings.cursorStyle === c.id}
                        onClick={() => updateSettings({ cursorStyle: c.id })}
                      >
                        {t(c.label)}
                      </button>
                    ))}
                  </div>
                </Row>
                <Row title={t("settings.cursorBlink")}>
                  <Switch
                    checked={settings.cursorBlink}
                    label={t("settings.cursorBlink")}
                    onChange={(cursorBlink) => updateSettings({ cursorBlink })}
                  />
                </Row>
                <Row title={t("settings.scrollback")} hint={t("settings.scrollback.hint")}>
                  <select
                    className="select"
                    aria-label={t("settings.scrollback")}
                    value={settings.scrollback}
                    onChange={(e) => updateSettings({ scrollback: Number(e.target.value) })}
                  >
                    {SCROLLBACK_CHOICES.map((n) => (
                      <option key={n} value={n}>
                        {t("settings.scrollback.lines", { lines: n.toLocaleString(getLanguage()) })}
                      </option>
                    ))}
                  </select>
                </Row>
              </div>
            </>
          )}

          {section === "shortcuts" && (
            <>
              <h2 className="settings__title">{t("settings.shortcuts.title")}</h2>
              <p className="settings__lead">
                {tRich("settings.shortcuts.lead", { platform: <strong>{PLATFORM}</strong> })}
              </p>
              {shortcutList().map((group) => (
                <div key={group.group}>
                  <h3 className="settings__subtitle">{t(group.group)}</h3>
                  <div className="settings__group">
                    {group.items
                      .filter((item) => item.keys.length > 0)
                      .map((item) => (
                      <div key={item.label} className="setting">
                        <div className="setting__title">{t(item.label)}</div>
                        <div className="setting__control">
                          {item.keys.map((k, i) => (
                            <span key={k} className="kbd-keys">
                              {i > 0 && <span className="kbd-keys__or">{t("settings.shortcuts.or")}</span>}
                              <kbd>{k}</kbd>
                            </span>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}

          <ModalEmbed.Provider value={true}>
            {section === "keys" && keys}
            {section === "account" && account}
          </ModalEmbed.Provider>
        </div>
      </main>
    </div>
  );
}
