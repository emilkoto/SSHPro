import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type AppInfo = { version: string; core_version: string };

export function App() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    invoke<AppInfo>("app_info").then(setInfo).catch((e) => setError(String(e)));
  }, []);

  return (
    <main className="splash">
      <h1>SSHPro</h1>
      {info && (
        <p>
          App {info.version} · núcleo {info.core_version}
        </p>
      )}
      {error && <p className="error">No se pudo contactar con el núcleo: {error}</p>}
    </main>
  );
}
