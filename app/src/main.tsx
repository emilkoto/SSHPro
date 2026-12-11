import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { backend } from "./ipc";
import { isMobile } from "./platform";
import { initTheme } from "./theme";
import "./styles.css";

// El teléfono tiene sus propios estilos, solo oscuros.
if (!isMobile) initTheme();

const root = createRoot(document.getElementById("root")!);

// Cada interfaz en su trozo: el teléfono no carga el editor ni el SFTP, y el
// escritorio no carga la barra de teclas.
if (isMobile) {
  void import("./mobile/MobileApp").then(({ MobileApp }) =>
    root.render(
      <StrictMode>
        <MobileApp />
      </StrictMode>,
    ),
  );
} else {
  void import("./App").then(({ App }) => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    // La ventana se crea oculta; se enseña cuando ya hay algo pintado (dos fotogramas después).
    requestAnimationFrame(() =>
      requestAnimationFrame(() => void backend.windowReady().catch(() => {})),
    );
  });
}
