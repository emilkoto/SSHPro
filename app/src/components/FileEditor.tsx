// Editor de archivos remotos (CodeMirror 6). Se carga bajo demanda desde SftpPane:
// este módulo y todo CodeMirror quedan fuera del paquete principal.
import { useCallback, useEffect, useRef, useState } from "react";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  HighlightStyle,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Text } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { errorMessage } from "../ipc";
import { detectLanguage } from "../editorLanguages";
import { t } from "../i18n";
import { IconDownload, IconFileText, IconSearch, IconWrap } from "../icons";
import { isMac } from "../shortcuts";
import { baseName, formatBytes } from "../sftpUtil";
import { Modal } from "./Modal";

type Props = {
  path: string;
  read: (path: string) => Promise<{ content: string; size: number; modified: number | null }>;
  write: (path: string, content: string) => Promise<void>;
  /** Tras guardar bien (el listado puede haber cambiado de tamaño y fecha). */
  onSaved: () => void;
  /** Descargar el archivo en vez de editarlo (se ofrece cuando no se puede abrir). */
  onDownload: () => void;
  onClose: () => void;
};

const WRAP_KEY = "sshpro.editor.wrap";
const MOD = isMac ? "⌘" : "Ctrl+";

// Tema con las variables de la app (styles.css): sigue al tema claro u oscuro.
const theme = EditorView.theme(
  {
    "&": { height: "100%", backgroundColor: "var(--bg-sunken)", color: "var(--text)", fontSize: "13px" },
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.5" },
    ".cm-content": { caretColor: "var(--accent)", padding: "8px 0" },
    ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
    "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
      { backgroundColor: "var(--selection)" },
    ".cm-gutters": {
      backgroundColor: "var(--bg-sunken)",
      color: "var(--faint)",
      border: "none",
      borderRight: "1px solid var(--border)",
    },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px 0 12px", minWidth: "36px" },
    ".cm-activeLine": { backgroundColor: "var(--line-active)" },
    ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text)" },
    ".cm-foldGutter .cm-gutterElement": { color: "var(--faint)", cursor: "pointer" },
    ".cm-foldPlaceholder": {
      backgroundColor: "var(--raised)",
      border: "1px solid var(--border-strong)",
      color: "var(--muted)",
    },
    ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
      backgroundColor: "var(--accent-soft)",
      outline: "1px solid rgba(79, 209, 165, 0.45)",
    },
    ".cm-selectionMatch": { backgroundColor: "rgba(110, 168, 242, 0.18)" },
    ".cm-searchMatch": { backgroundColor: "rgba(242, 184, 92, 0.25)", outline: "1px solid rgba(242, 184, 92, 0.5)" },
    ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "rgba(242, 184, 92, 0.55)" },
    ".cm-panels": { backgroundColor: "var(--panel)", color: "var(--text)" },
    ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border)" },
    ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border)" },
    ".cm-panel.cm-search": { padding: "8px 30px 6px 10px", fontFamily: "system-ui, -apple-system, 'Segoe UI', sans-serif" },
    ".cm-panel.cm-search label": { color: "var(--muted)", fontSize: "12px" },
    ".cm-panel.cm-search [name=close]": { color: "var(--muted)", fontSize: "18px", padding: "2px 8px", cursor: "pointer" },
    ".cm-textfield": {
      backgroundColor: "var(--bg-sunken)",
      border: "1px solid var(--border-strong)",
      borderRadius: "5px",
      color: "var(--text)",
      padding: "3px 7px",
      fontSize: "12px",
    },
    ".cm-button": {
      backgroundImage: "none",
      backgroundColor: "var(--raised)",
      border: "1px solid var(--border-strong)",
      borderRadius: "5px",
      color: "var(--text)",
      padding: "3px 9px",
      fontSize: "12px",
      cursor: "pointer",
    },
    ".cm-button:hover": { backgroundColor: "var(--hover)" },
    ".cm-tooltip": {
      backgroundColor: "var(--raised)",
      border: "1px solid var(--border-strong)",
      color: "var(--text)",
    },
  },
  { dark: true },
);

// Tonos del resaltado: variables --syn-* de styles.css.
const highlight = HighlightStyle.define([
  { tag: [tags.comment, tags.meta], color: "var(--syn-comment)", fontStyle: "italic" },
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.controlKeyword], color: "var(--syn-keyword)" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: "var(--syn-string)" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], color: "var(--syn-number)" },
  { tag: [tags.propertyName, tags.attributeName], color: "var(--syn-property)" },
  { tag: [tags.definition(tags.variableName), tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--syn-function)" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: "var(--syn-type)" },
  { tag: [tags.variableName, tags.labelName], color: "var(--syn-variable)" },
  { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: "var(--syn-punctuation)" },
  { tag: [tags.heading, tags.strong], color: "var(--syn-heading)", fontWeight: "600" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: [tags.link, tags.url], color: "var(--syn-property)", textDecoration: "underline" },
  { tag: tags.invalid, color: "#ff6b70" },
]);

// Textos de la búsqueda de CodeMirror en el idioma activo al abrir el editor.
const phrases = () =>
  EditorState.phrases.of({
    Find: t("editor.cm.find"),
    Replace: t("editor.cm.replaceField"),
    next: t("editor.cm.next"),
    previous: t("editor.cm.previous"),
    all: t("editor.cm.all"),
    "match case": t("editor.cm.matchCase"),
    regexp: t("editor.cm.regexp"),
    "by word": t("editor.cm.byWord"),
    replace: t("editor.cm.replace"),
    "replace all": t("editor.cm.replaceAll"),
    close: t("editor.cm.close"),
    "current match": t("editor.cm.currentMatch"),
    "on line": t("editor.cm.onLine"),
    "Go to line": t("editor.cm.goToLine"),
    go: t("editor.cm.go"),
    "Folded lines": t("editor.cm.foldedLines"),
    "Unfolded lines": t("editor.cm.unfoldedLines"),
    to: t("editor.cm.to"),
    "folded code": t("editor.cm.foldedCode"),
    unfold: t("editor.cm.unfold"),
    "Fold line": t("editor.cm.foldLine"),
    "Unfold line": t("editor.cm.unfoldLine"),
  });

type Loaded = { size: number; crlf: boolean };

// En la app empaquetada Tauri añade un nonce a `style-src`, y con él
// 'unsafe-inline' deja de valer: la etiqueta <style> que crea CodeMirror
// necesita ese mismo nonce o el editor se queda sin estilos (texto invisible).
// Se toma del <style> de index.html, al que Tauri ya se lo pone.
const cspNonce = () => {
  const nonce = document.querySelector<HTMLStyleElement>("style[nonce]")?.nonce;
  return nonce ? EditorView.cspNonce.of(nonce) : [];
};

export default function FileEditor({ path, read, write, onSaved, onDownload, onClose }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  /** Contenido tal como está en el servidor (lo último leído o guardado). */
  const savedRef = useRef<Text | null>(null);
  const wrapCompartment = useRef(new Compartment()).current;
  const languageCompartment = useRef(new Compartment()).current;

  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [cursor, setCursor] = useState({ line: 1, col: 1 });
  const [wrap, setWrap] = useState(() => localStorage.getItem(WRAP_KEY) === "1");
  const [asking, setAsking] = useState<"close" | null>(null);
  const language = detectLanguage(path);

  const readRef = useRef(read);
  readRef.current = read;
  const writeRef = useRef(write);
  writeRef.current = write;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const wrapRef = useRef(wrap);
  wrapRef.current = wrap;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const savingRef = useRef(false);

  /** Guarda; devuelve true si el servidor tiene ya el contenido actual. */
  const save = useCallback(async (): Promise<boolean> => {
    const view = viewRef.current;
    if (!view || savingRef.current) return false;
    const doc = view.state.doc;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const content = view.state.sliceDoc();
      await writeRef.current(path, content);
      savedRef.current = doc;
      setLoaded((prev) => prev && { ...prev, size: new TextEncoder().encode(content).length });
      const current = viewRef.current?.state.doc ?? doc;
      setDirty(!current.eq(doc)); // se pudo seguir escribiendo mientras se guardaba
      setSavedAt(Date.now());
      onSavedRef.current();
      return current.eq(doc);
    } catch (e) {
      setSaveError(errorMessage(e));
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [path]);

  const requestClose = useCallback(() => {
    if (dirtyRef.current) setAsking("close");
    else onClose();
  }, [onClose]);
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  const saveRef = useRef(save);
  saveRef.current = save;

  // Carga del archivo y creación del editor.
  useEffect(() => {
    let disposed = false;
    setLoaded(null);
    setLoadError(null);
    setDirty(false);
    setSaveError(null);

    readRef.current(path).then(
      (file) => {
        const parent = hostRef.current;
        if (disposed || !parent) return;
        // Solo si todo el archivo usa CRLF; con finales mezclados se normaliza a LF.
        const crlf = file.content.includes("\r\n") && !/(^|[^\r])\n/.test(file.content);
        const state = EditorState.create({
          doc: file.content,
          extensions: [
            crlf ? EditorState.lineSeparator.of("\r\n") : [],
            lineNumbers(),
            highlightActiveLineGutter(),
            foldGutter(),
            history(),
            drawSelection(),
            indentOnInput(),
            bracketMatching(),
            highlightActiveLine(),
            highlightSelectionMatches(),
            search({ top: true }),
            EditorState.allowMultipleSelections.of(true),
            EditorState.tabSize.of(4),
            indentUnit.of("  "),
            phrases(),
            cspNonce(),
            theme,
            syntaxHighlighting(highlight),
            wrapCompartment.of(wrapRef.current ? EditorView.lineWrapping : []),
            languageCompartment.of([]),
            keymap.of([
              {
                key: "Mod-s",
                preventDefault: true,
                run: () => {
                  void saveRef.current();
                  return true;
                },
              },
              ...searchKeymap,
              ...historyKeymap,
              ...foldKeymap,
              ...defaultKeymap,
              indentWithTab,
              // Lo último: Escape cierra el editor solo si nadie más lo quiso (p. ej. la búsqueda).
              {
                key: "Escape",
                run: () => {
                  requestCloseRef.current();
                  return true;
                },
              },
            ]),
            EditorView.updateListener.of((update) => {
              if (update.docChanged) {
                const saved = savedRef.current;
                setDirty(saved ? !update.state.doc.eq(saved) : true);
              }
              if (update.docChanged || update.selectionSet) {
                const head = update.state.selection.main.head;
                const line = update.state.doc.lineAt(head);
                setCursor({ line: line.number, col: head - line.from + 1 });
              }
            }),
          ],
        });
        savedRef.current = state.doc;
        const view = new EditorView({ state, parent });
        viewRef.current = view;
        setLoaded({ size: file.size, crlf });

        detectLanguage(path)
          ?.load()
          .then((extension) => {
            if (viewRef.current === view) {
              view.dispatch({ effects: languageCompartment.reconfigure(extension) });
            }
          })
          .catch(() => {}); // sin resaltado: el archivo se edita igual
      },
      (e) => {
        if (!disposed) setLoadError(errorMessage(e));
      },
    );

    return () => {
      disposed = true;
      viewRef.current?.destroy();
      viewRef.current = null;
      savedRef.current = null;
    };
  }, [path, attempt, wrapCompartment, languageCompartment]);

  // El contenedor estaba oculto mientras cargaba: el foco se da cuando ya se ve.
  useEffect(() => {
    if (loaded) viewRef.current?.focus();
  }, [loaded]);

  const toggleWrap = () => {
    const next = !wrap;
    setWrap(next);
    localStorage.setItem(WRAP_KEY, next ? "1" : "0");
    viewRef.current?.dispatch({
      effects: wrapCompartment.reconfigure(next ? EditorView.lineWrapping : []),
    });
    viewRef.current?.focus();
  };

  const openSearch = () => {
    const view = viewRef.current;
    if (view) openSearchPanel(view);
  };

  // Teclas fuera del texto (búsqueda, botones, estados de carga): CodeMirror solo ve las
  // del texto y marca como atendidas las suyas (p. ej. Escape cierra antes la búsqueda).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.defaultPrevented || !target?.closest?.(".modal--editor")) return;
      if ((isMac ? e.metaKey : e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void saveRef.current();
      } else if (e.key === "Escape") {
        e.preventDefault();
        requestCloseRef.current();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // El aviso de «guardado» se apaga solo.
  useEffect(() => {
    if (savedAt === null) return;
    const timer = window.setTimeout(() => setSavedAt(null), 2500);
    return () => window.clearTimeout(timer);
  }, [savedAt]);

  const name = baseName(path);
  const ready = loaded !== null;
  const status = saving
    ? t("common.saving")
    : dirty
      ? t("editor.status.unsaved")
      : savedAt !== null
        ? t("editor.status.saved")
        : null;

  return (
    <>
      <Modal
        title={`${dirty ? "● " : ""}${path}`}
        icon={<IconFileText size={18} />}
        className="modal--editor"
        width={1100}
        escape={false}
        onClose={requestClose}
        footer={
          <>
            <div className="editor__status" aria-live="polite">
              {ready && (
                <>
                  <span>{language?.label ?? t("editor.plainText")}</span>
                  <span>{t("editor.position", { line: cursor.line, col: cursor.col })}</span>
                  {loaded.crlf && <span title={t("editor.crlfTitle")}>CRLF</span>}
                  <span>{formatBytes(loaded.size)}</span>
                  {status && (
                    <span className={`editor__state${dirty && !saving ? " editor__state--dirty" : ""}`}>
                      {status}
                    </span>
                  )}
                </>
              )}
            </div>
            {ready && (
              <>
                <button
                  className="icon-btn"
                  title={t("editor.search", { shortcut: `${MOD}F` })}
                  aria-label={t("editor.searchAria")}
                  onClick={openSearch}
                >
                  <IconSearch size={14} />
                </button>
                <button
                  className={`icon-btn${wrap ? " is-on" : ""}`}
                  title={t("editor.wrap")}
                  aria-label={t("editor.wrap")}
                  aria-pressed={wrap}
                  onClick={toggleWrap}
                >
                  <IconWrap size={14} />
                </button>
              </>
            )}
            <button className="btn" onClick={requestClose}>
              {t("common.close")}
            </button>
            {ready && (
              <button
                className="btn btn--primary"
                disabled={!dirty || saving}
                title={t("editor.saveShortcut", { shortcut: `${MOD}S` })}
                onClick={() => void save()}
              >
                {saving ? t("common.saving") : t("common.save")}
              </button>
            )}
          </>
        }
      >
        <div className="editor">
          {saveError && (
            <div className="alert alert--danger editor__alert" role="alert">
              <strong>{t("editor.saveFailed")}</strong> {saveError}
            </div>
          )}
          {!ready && !loadError && (
            <div className="editor__center" role="status">
              <span className="spinner" aria-hidden="true" />
              <span className="muted">{t("editor.opening", { name })}</span>
            </div>
          )}
          {loadError && (
            <div className="editor__center" role="alert">
              <IconFileText size={32} />
              <strong>{t("editor.cannotOpen", { name })}</strong>
              <span className="muted editor__reason">{loadError}</span>
              <div className="editor__actions">
                <button className="btn" onClick={() => setAttempt((n) => n + 1)}>
                  {t("common.retry")}
                </button>
                <button
                  className="btn btn--primary"
                  data-autofocus
                  onClick={() => {
                    onDownload();
                    onClose();
                  }}
                >
                  <IconDownload /> {t("sftp.download")}
                </button>
              </div>
            </div>
          )}
          <div ref={hostRef} className="editor__host" hidden={!ready} />
        </div>
      </Modal>

      {asking === "close" && (
        <Modal
          title={t("editor.unsavedTitle")}
          width={420}
          onClose={() => setAsking(null)}
          footer={
            <>
              <button className="btn" onClick={() => setAsking(null)}>
                {t("editor.keepEditing")}
              </button>
              <button className="btn btn--danger-outline" onClick={onClose}>
                {t("editor.discard")}
              </button>
              <button
                className="btn btn--primary"
                data-autofocus
                onClick={() => {
                  setAsking(null);
                  void save().then((ok) => {
                    if (ok) onClose();
                  });
                }}
              >
                {t("editor.saveAndClose")}
              </button>
            </>
          }
        >
          <p className="modal__text">
            {t("editor.unsavedBody", { name })}
          </p>
        </Modal>
      )}
    </>
  );
}
