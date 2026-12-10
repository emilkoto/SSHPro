// Temas de color de los terminales. El primero es el de la app.
import type { ITheme } from "@xterm/xterm";

export type TerminalTheme = { id: string; name: string; dark: boolean; colors: ITheme };

type Ansi = [string, string, string, string, string, string, string, string];

/** `normal` y `bright`: negro, rojo, verde, amarillo, azul, magenta, cian, blanco. */
function theme(
  id: string,
  name: string,
  base: { background: string; foreground: string; cursor: string; selection: string; dark?: boolean },
  normal: Ansi,
  bright: Ansi,
): TerminalTheme {
  const [black, red, green, yellow, blue, magenta, cyan, white] = normal;
  const [brightBlack, brightRed, brightGreen, brightYellow, brightBlue, brightMagenta, brightCyan, brightWhite] =
    bright;
  return {
    id,
    name,
    dark: base.dark ?? true,
    colors: {
      background: base.background,
      foreground: base.foreground,
      cursor: base.cursor,
      cursorAccent: base.background,
      selectionBackground: base.selection,
      black,
      red,
      green,
      yellow,
      blue,
      magenta,
      cyan,
      white,
      brightBlack,
      brightRed,
      brightGreen,
      brightYellow,
      brightBlue,
      brightMagenta,
      brightCyan,
      brightWhite,
    },
  };
}

export const TERMINAL_THEMES: TerminalTheme[] = [
  theme(
    "sshpro",
    "SSHPro",
    { background: "#0f1115", foreground: "#dfe3ea", cursor: "#4fd1a5", selection: "#2f5d52" },
    ["#1b1e26", "#f0717a", "#6fd49b", "#e6c170", "#6ea8f2", "#c58af0", "#5fcfd6", "#cfd4de"],
    ["#5d6577", "#ff8f97", "#8ee6b4", "#f3d68f", "#93c0ff", "#d9a8ff", "#85e2e8", "#f4f6fa"],
  ),
  theme(
    "dracula",
    "Dracula",
    { background: "#282a36", foreground: "#f8f8f2", cursor: "#f8f8f2", selection: "#44475a" },
    ["#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2"],
    ["#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff"],
  ),
  theme(
    "nord",
    "Nord",
    { background: "#2e3440", foreground: "#d8dee9", cursor: "#d8dee9", selection: "#434c5e" },
    ["#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0"],
    ["#4c566a", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4"],
  ),
  theme(
    "tokyo-night",
    "Tokyo Night",
    { background: "#1a1b26", foreground: "#c0caf5", cursor: "#c0caf5", selection: "#283457" },
    ["#15161e", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6"],
    ["#414868", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5"],
  ),
  theme(
    "one-dark",
    "One Dark",
    { background: "#282c34", foreground: "#abb2bf", cursor: "#528bff", selection: "#3e4451" },
    ["#282c34", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#abb2bf"],
    ["#5c6370", "#e06c75", "#98c379", "#e5c07b", "#61afef", "#c678dd", "#56b6c2", "#ffffff"],
  ),
  theme(
    "gruvbox",
    "Gruvbox",
    { background: "#282828", foreground: "#ebdbb2", cursor: "#ebdbb2", selection: "#504945" },
    ["#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984"],
    ["#928374", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2"],
  ),
  theme(
    "solarized-dark",
    "Solarized Dark",
    { background: "#002b36", foreground: "#839496", cursor: "#93a1a1", selection: "#073642" },
    ["#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5"],
    ["#586e75", "#cb4b16", "#859900", "#b58900", "#268bd2", "#6c71c4", "#2aa198", "#fdf6e3"],
  ),
  theme(
    "light",
    "Claro",
    { background: "#ffffff", foreground: "#24292f", cursor: "#0969da", selection: "#b6d6fd", dark: false },
    ["#24292f", "#cf222e", "#116329", "#7d4e00", "#0969da", "#8250df", "#1b7c83", "#6e7781"],
    ["#57606a", "#a40e26", "#1a7f37", "#9a6700", "#218bff", "#a475f9", "#3192aa", "#8c959f"],
  ),
];

export const terminalTheme = (id: string): TerminalTheme =>
  TERMINAL_THEMES.find((t) => t.id === id) ?? TERMINAL_THEMES[0];
