import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { backend } from "./ipc";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// La ventana se crea oculta; se enseña cuando ya hay algo pintado (dos fotogramas después).
requestAnimationFrame(() =>
  requestAnimationFrame(() => void backend.windowReady().catch(() => {})),
);
