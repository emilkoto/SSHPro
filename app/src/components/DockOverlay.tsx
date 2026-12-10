import { useSyncExternalStore } from "react";
import type { DockDrag } from "../dockDrag";

/** Lo que se ve mientras se arrastra una pestaña o un panel (dockDrag.ts). */
export function DockOverlay({ drag }: { drag: DockDrag }) {
  const view = useSyncExternalStore(drag.subscribe, drag.get);
  if (!view) return null;
  return (
    <>
      {view.origin && <div className="dock-origin" style={view.origin} aria-hidden="true" />}
      {view.preview && <div className="dock-preview" style={view.preview} aria-hidden="true" />}
      {view.marker && <div className="dock-marker" style={view.marker} aria-hidden="true" />}
      <div
        className={`drag-ghost${view.ok ? " is-ok" : ""}`}
        style={{ left: view.x + 12, top: view.y + 10 }}
        aria-hidden="true"
      >
        <span>{view.label}</span>
      </div>
    </>
  );
}
