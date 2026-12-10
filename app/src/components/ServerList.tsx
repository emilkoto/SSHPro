import { useState, type FormEvent } from "react";
import { backend, errorMessage, type AccountState } from "../ipc";
import { isInsecureUrl, parseServerUrl } from "../account";
import { t } from "../i18n";
import { IconDown, IconPlus, IconTrash, IconUp } from "../icons";

type Props = {
  servers: string[];
  disabled: boolean;
  onChanged: (account: AccountState) => void;
};

type Check = { state: "checking" } | { state: "ok"; version: string } | { state: "error"; error: string };

/** Lista de URLs del backend, por orden de preferencia. Cada cambio se guarda al momento. */
export function ServerList({ servers, disabled, onChanged }: Props) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const locked = disabled || saving;

  const save = async (next: string[]): Promise<boolean> => {
    setSaving(true);
    setError(null);
    try {
      onChanged(await backend.serversSet(next));
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (locked) return;
    const url = parseServerUrl(draft);
    if (!url) {
      setError(t("servers.errorUrl"));
      return;
    }
    if (servers.includes(url)) {
      setError(t("servers.errorDuplicate"));
      return;
    }
    if (await save([...servers, url])) setDraft("");
  };

  const move = (index: number, delta: number) => {
    const next = [...servers];
    [next[index], next[index + delta]] = [next[index + delta], next[index]];
    void save(next);
  };

  const check = async (url: string) => {
    setChecks((c) => ({ ...c, [url]: { state: "checking" } }));
    let result: Check;
    try {
      result = { state: "ok", version: (await backend.serverCheck(url)).version };
    } catch (e) {
      result = { state: "error", error: errorMessage(e) };
    }
    setChecks((c) => ({ ...c, [url]: result }));
  };

  return (
    <fieldset className="servers">
      <legend>
        {t("servers.legend")} <span className="muted">{t("servers.legendHint")}</span>
      </legend>
      {servers.length === 0 && (
        <p className="muted servers__empty">{t("servers.empty")}</p>
      )}
      <ul className="servers__list">
        {servers.map((url, i) => {
          const c = checks[url];
          return (
            <li key={url} className="servers__item">
              <span className="endpoints__prio">{i + 1}</span>
              <span className="servers__main">
                <span className="servers__url mono">{url}</span>
                {isInsecureUrl(url) && <span className="tag tag--warn">{t("servers.unencrypted")}</span>}
                {c?.state === "ok" && <span className="servers__ok">{t("servers.ok", { version: c.version })}</span>}
                {c?.state === "error" && (
                  <span className="form-error" role="alert">
                    {c.error}
                  </span>
                )}
              </span>
              <button
                type="button"
                className="btn btn--sm"
                disabled={c?.state === "checking"}
                onClick={() => void check(url)}
              >
                {c?.state === "checking" ? t("servers.testing") : t("servers.test")}
              </button>
              <span className="endpoints__btns">
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t("servers.moveUpAria", { url })}
                  title={t("servers.moveUp")}
                  disabled={locked || i === 0}
                  onClick={() => move(i, -1)}
                >
                  <IconUp />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={t("servers.moveDownAria", { url })}
                  title={t("servers.moveDown")}
                  disabled={locked || i === servers.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <IconDown />
                </button>
                <button
                  type="button"
                  className="icon-btn icon-btn--danger"
                  aria-label={t("servers.removeAria", { url })}
                  title={t("common.remove")}
                  disabled={locked}
                  onClick={() => void save(servers.filter((s) => s !== url))}
                >
                  <IconTrash />
                </button>
              </span>
            </li>
          );
        })}
      </ul>
      {servers.some(isInsecureUrl) && (
        <p className="alert alert--warn" role="note">
          <strong>{t("servers.insecureTitle")}</strong> {t("servers.insecureBody")}
        </p>
      )}
      <form className="form servers__add" onSubmit={add} noValidate>
        <input
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          placeholder={t("servers.placeholder")}
          aria-label={t("servers.newAria")}
          aria-invalid={Boolean(error)}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          className="mono"
        />
        <button type="submit" className="btn" disabled={locked || !draft.trim()}>
          <IconPlus /> {t("common.add")}
        </button>
      </form>
      {error && (
        <span className="form-error" role="alert">
          {error}
        </span>
      )}
    </fieldset>
  );
}
