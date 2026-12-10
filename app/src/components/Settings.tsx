// Página de ajustes: ocupa la ventana, con las secciones a la izquierda.
// "Claves SSH" y "Cuenta" son los mismos diálogos de siempre, pintados en línea.
import { useEffect, type ReactNode } from "react";
import {
  IconClose,
  IconKey,
  IconKeyboard,
  IconSettings,
  IconTerminal,
  IconUser,
} from "../icons";
import {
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
import { PLATFORM, SHORTCUT_LIST } from "../shortcuts";
import { TERMINAL_THEMES, terminalTheme, type TerminalTheme } from "../terminalThemes";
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
};

const SECTIONS: { id: SettingsSection; label: string; icon: ReactNode }[] = [
  { id: "general", label: "General", icon: <IconSettings /> },
  { id: "terminal", label: "Terminal", icon: <IconTerminal /> },
  { id: "shortcuts", label: "Atajos", icon: <IconKeyboard /> },
  { id: "keys", label: "Claves SSH", icon: <IconKey /> },
  { id: "account", label: "Cuenta", icon: <IconUser /> },
];

const CURSORS: { id: CursorStyle; label: string }[] = [
  { id: "block", label: "Bloque" },
  { id: "bar", label: "Barra" },
  { id: "underline", label: "Subrayado" },
];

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
          <span style={{ color: c.yellow }}>notas.txt</span>
        </span>
        <span>
          <span style={{ color: c.red }}>error</span>{" "}
          <span style={{ color: c.magenta }}>warn</span>{" "}
          <span className="theme-card__cursor" style={{ background: c.cursor }} />
        </span>
      </span>
      <span className="theme-card__name">{theme.name}</span>
    </button>
  );
}

export function Settings({ section, onSection, onClose, keys, account, about }: Props) {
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
    <div className="settings modal-backdrop--window" role="dialog" aria-label="Ajustes">
      <aside className="settings__nav">
        <h1 className="settings__heading">Ajustes</h1>
        <nav aria-label="Secciones de ajustes">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              className={`settings__link${section === s.id ? " is-active" : ""}`}
              aria-current={section === s.id ? "page" : undefined}
              onClick={() => onSection(s.id)}
            >
              {s.icon}
              {s.label}
            </button>
          ))}
        </nav>
        <div className="settings__about">{about}</div>
      </aside>

      <main className="settings__main">
        <button
          className="icon-btn settings__close"
          title="Cerrar los ajustes (Esc)"
          aria-label="Cerrar los ajustes"
          onClick={onClose}
        >
          <IconClose />
        </button>

        <div className="settings__content">
          {section === "general" && (
            <>
              <h2 className="settings__title">General</h2>
              <div className="settings__group">
                <Row
                  title="Confirmar al cerrar una pestaña conectada"
                  hint="Evita cortar una sesión por un atajo pulsado sin querer."
                >
                  <Switch
                    checked={settings.confirmClose}
                    label="Confirmar al cerrar una pestaña conectada"
                    onChange={(confirmClose) => updateSettings({ confirmClose })}
                  />
                </Row>
                <Row
                  title="Barra lateral recogida"
                  hint="Deja solo la tira de iconos. En una ventana estrecha se recoge sola."
                >
                  <Switch
                    checked={settings.sidebarCollapsed}
                    label="Barra lateral recogida"
                    onChange={(sidebarCollapsed) => updateSettings({ sidebarCollapsed })}
                  />
                </Row>
              </div>
              <div className="settings__group">
                <Row
                  title="Restablecer los ajustes"
                  hint="Vuelve a los valores iniciales. No toca hosts, claves ni la cuenta."
                >
                  <button className="btn" onClick={resetSettings}>
                    Restablecer
                  </button>
                </Row>
              </div>
            </>
          )}

          {section === "terminal" && (
            <>
              <h2 className="settings__title">Terminal</h2>
              <h3 className="settings__subtitle">Tema</h3>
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

              <h3 className="settings__subtitle">Texto y cursor</h3>
              <div className="settings__group">
                <Row title="Fuente" hint="Si no está instalada se usa la del sistema.">
                  <select
                    className="select"
                    aria-label="Fuente del terminal"
                    value={settings.terminalFont}
                    onChange={(e) => updateSettings({ terminalFont: e.target.value })}
                  >
                    {TERMINAL_FONTS.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </Row>
                <Row title="Tamaño del texto">
                  <div className="stepper">
                    <button
                      className="btn btn--sm"
                      aria-label="Texto más pequeño"
                      disabled={settings.fontSize <= FONT_SIZE.min}
                      onClick={() => updateSettings({ fontSize: settings.fontSize - 1 })}
                    >
                      −
                    </button>
                    <span className="stepper__value" aria-live="polite">
                      {settings.fontSize} px
                    </span>
                    <button
                      className="btn btn--sm"
                      aria-label="Texto más grande"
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
                        {DEFAULT_SETTINGS.fontSize} px
                      </button>
                    )}
                  </div>
                </Row>
                <Row title="Forma del cursor">
                  <div className="segmented" role="group" aria-label="Forma del cursor">
                    {CURSORS.map((c) => (
                      <button
                        key={c.id}
                        className={settings.cursorStyle === c.id ? "is-active" : ""}
                        aria-pressed={settings.cursorStyle === c.id}
                        onClick={() => updateSettings({ cursorStyle: c.id })}
                      >
                        {c.label}
                      </button>
                    ))}
                  </div>
                </Row>
                <Row title="Cursor parpadeante">
                  <Switch
                    checked={settings.cursorBlink}
                    label="Cursor parpadeante"
                    onChange={(cursorBlink) => updateSettings({ cursorBlink })}
                  />
                </Row>
                <Row title="Historial" hint="Líneas que guarda cada terminal para volver atrás.">
                  <select
                    className="select"
                    aria-label="Líneas de historial"
                    value={settings.scrollback}
                    onChange={(e) => updateSettings({ scrollback: Number(e.target.value) })}
                  >
                    {SCROLLBACK_CHOICES.map((n) => (
                      <option key={n} value={n}>
                        {n.toLocaleString("es")} líneas
                      </option>
                    ))}
                  </select>
                </Row>
              </div>
            </>
          )}

          {section === "shortcuts" && (
            <>
              <h2 className="settings__title">Atajos de teclado</h2>
              <p className="settings__lead">
                Atajos para <strong>{PLATFORM}</strong>, el sistema en el que corre la app.
                {" "}Las combinaciones de Ctrl con una letra sola llegan siempre al servidor.
              </p>
              {SHORTCUT_LIST.map((group) => (
                <div key={group.group}>
                  <h3 className="settings__subtitle">{group.group}</h3>
                  <div className="settings__group">
                    {group.items.map((item) => (
                      <div key={item.label} className="setting">
                        <div className="setting__title">{item.label}</div>
                        <div className="setting__control">
                          {item.keys.map((k, i) => (
                            <span key={k} className="keys">
                              {i > 0 && <span className="keys__or">o</span>}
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
