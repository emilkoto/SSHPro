// Lenguajes del editor de archivos. Cada uno se carga bajo demanda (import
// dinámico) para que ni el paquete principal ni el del editor carguen con todos.
import { StreamLanguage, type StreamParser } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { t } from "./i18n";

export type EditorLanguage = {
  id: string;
  /** Nombre que se muestra en la barra de estado. */
  label: string;
  load: () => Promise<Extension>;
};

const legacy = async (mode: Promise<Record<string, unknown>>, name: string): Promise<Extension> =>
  StreamLanguage.define((await mode)[name] as StreamParser<unknown>);

const js = (label: string, options: { jsx?: boolean; typescript?: boolean }): EditorLanguage => ({
  id: label.toLowerCase(),
  label,
  load: async () => (await import("@codemirror/lang-javascript")).javascript(options),
});

const LANGUAGES = {
  json: { id: "json", label: "JSON", load: async () => (await import("@codemirror/lang-json")).json() },
  yaml: { id: "yaml", label: "YAML", load: async () => (await import("@codemirror/lang-yaml")).yaml() },
  javascript: js("JavaScript", {}),
  jsx: js("JSX", { jsx: true }),
  typescript: js("TypeScript", { typescript: true }),
  tsx: js("TSX", { jsx: true, typescript: true }),
  python: { id: "python", label: "Python", load: async () => (await import("@codemirror/lang-python")).python() },
  markdown: {
    id: "markdown",
    label: "Markdown",
    load: async () => (await import("@codemirror/lang-markdown")).markdown(),
  },
  xml: { id: "xml", label: "XML", load: async () => (await import("@codemirror/lang-xml")).xml() },
  html: { id: "html", label: "HTML", load: async () => (await import("@codemirror/lang-html")).html() },
  sql: { id: "sql", label: "SQL", load: async () => (await import("@codemirror/lang-sql")).sql() },
  shell: { id: "shell", label: "Shell", load: () => legacy(import("@codemirror/legacy-modes/mode/shell"), "shell") },
  nginx: { id: "nginx", label: "nginx", load: () => legacy(import("@codemirror/legacy-modes/mode/nginx"), "nginx") },
  properties: {
    id: "properties",
    get label() {
      return t("editor.lang.properties");
    },
    load: () => legacy(import("@codemirror/legacy-modes/mode/properties"), "properties"),
  },
  toml: { id: "toml", label: "TOML", load: () => legacy(import("@codemirror/legacy-modes/mode/toml"), "toml") },
  dockerfile: {
    id: "dockerfile",
    label: "Dockerfile",
    load: () => legacy(import("@codemirror/legacy-modes/mode/dockerfile"), "dockerFile"),
  },
  css: { id: "css", label: "CSS", load: () => legacy(import("@codemirror/legacy-modes/mode/css"), "css") },
} satisfies Record<string, EditorLanguage>;

const BY_EXTENSION: Record<string, EditorLanguage> = {
  json: LANGUAGES.json,
  jsonc: LANGUAGES.json,
  json5: LANGUAGES.json,
  yaml: LANGUAGES.yaml,
  yml: LANGUAGES.yaml,
  js: LANGUAGES.javascript,
  mjs: LANGUAGES.javascript,
  cjs: LANGUAGES.javascript,
  jsx: LANGUAGES.jsx,
  ts: LANGUAGES.typescript,
  mts: LANGUAGES.typescript,
  cts: LANGUAGES.typescript,
  tsx: LANGUAGES.tsx,
  py: LANGUAGES.python,
  md: LANGUAGES.markdown,
  markdown: LANGUAGES.markdown,
  xml: LANGUAGES.xml,
  svg: LANGUAGES.xml,
  xsl: LANGUAGES.xml,
  plist: LANGUAGES.xml,
  html: LANGUAGES.html,
  htm: LANGUAGES.html,
  vue: LANGUAGES.html,
  sql: LANGUAGES.sql,
  sh: LANGUAGES.shell,
  bash: LANGUAGES.shell,
  zsh: LANGUAGES.shell,
  ksh: LANGUAGES.shell,
  ini: LANGUAGES.properties,
  cfg: LANGUAGES.properties,
  cnf: LANGUAGES.properties,
  conf: LANGUAGES.properties,
  properties: LANGUAGES.properties,
  env: LANGUAGES.properties,
  service: LANGUAGES.properties,
  socket: LANGUAGES.properties,
  timer: LANGUAGES.properties,
  mount: LANGUAGES.properties,
  toml: LANGUAGES.toml,
  css: LANGUAGES.css,
};

const SHELL_NAMES =
  /^\.?(bashrc|bash_profile|bash_aliases|bash_logout|profile|zshrc|zprofile|zshenv|kshrc|xinitrc|xprofile)$/;

/** Lenguaje según el nombre del archivo y su ruta; null = texto sin resaltar. */
export function detectLanguage(path: string): EditorLanguage | null {
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf("/") + 1);

  if (/^(dockerfile|containerfile)(\..+)?$/.test(name) || name.endsWith(".dockerfile")) {
    return LANGUAGES.dockerfile;
  }
  if (/^\.env(\..+)?$/.test(name) || name === "environment") return LANGUAGES.properties;
  if (SHELL_NAMES.test(name)) return LANGUAGES.shell;
  // nginx.conf, y cualquier .conf o sitio bajo una carpeta de nginx
  if (
    name === "nginx.conf" ||
    (/\/nginx\//.test(lower) && (name.endsWith(".conf") || /\/(sites|conf\.d|snippets)[^/]*\//.test(lower)))
  ) {
    return LANGUAGES.nginx;
  }
  if (name === "docker-compose" || name === ".clang-format" || name === ".yamllint") return LANGUAGES.yaml;
  if (/^\.(babelrc|eslintrc|prettierrc)$/.test(name) || name === "composer.lock") return LANGUAGES.json;
  if (name === ".gitconfig" || name === ".editorconfig" || name === ".npmrc") return LANGUAGES.properties;

  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const ext = name.slice(dot + 1);
  const direct = BY_EXTENSION[ext];
  if (direct) return direct;
  // Copias: `nginx.conf.bak`, `config.yml.example`
  if (/^(bak|old|orig|save|dist|example|sample|default)$/.test(ext)) {
    return detectLanguage(path.slice(0, path.length - ext.length - 1));
  }
  return null;
}
