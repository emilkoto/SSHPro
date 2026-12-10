import { useMemo, useRef, type PointerEvent } from "react";
import type { Id, SessionKind } from "../ipc";
import {
  clampRatio,
  computeLayout,
  type Divider,
  type LayoutNode,
  type PaneId,
  type SplitDir,
} from "../layout";
import type { PaneSnapshot } from "../tabTransfer";
import { SftpPane } from "./SftpPane";
import { TerminalPane, type TabState } from "./TerminalPane";

export type Pane = {
  id: PaneId;
  kind: SessionKind;
  hostId: Id;
  endpointId: Id | null;
  title: string;
  state: TabState;
  /** El panel llegó de otra ventana con esta instantánea. */
  adopt?: PaneSnapshot;
};

type Props = {
  layout: LayoutNode;
  /** En orden de creación: el orden en el DOM no cambia al reorganizar. */
  panes: Pane[];
  focused: PaneId;
  visible: boolean;
  onFocusPane: (pane: PaneId) => void;
  onSplitPane: (pane: PaneId, dir: SplitDir) => void;
  onClosePane: (pane: PaneId) => void;
  /** Abre un panel SFTP junto al terminal `pane`, por el endpoint con esa etiqueta. */
  onOpenSftp: (pane: PaneId, endpointLabel: string | null) => void;
  onRatio: (splitId: string, ratio: number) => void;
  onPaneState: (pane: PaneId, state: TabState) => void;
  onConnected: () => void;
};

const pct = (v: number) => `${v * 100}%`;

export function SplitView({
  layout,
  panes,
  focused,
  visible,
  onFocusPane,
  onSplitPane,
  onClosePane,
  onOpenSftp,
  onRatio,
  onPaneState,
  onConnected,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { rects, dividers } = useMemo(() => computeLayout(layout), [layout]);

  const drag = (e: PointerEvent, d: Divider) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const box = rootRef.current?.getBoundingClientRect();
    if (!box) return;
    const row = d.dir === "row";
    const start = row ? box.left + d.area.x * box.width : box.top + d.area.y * box.height;
    const size = row ? d.area.w * box.width : d.area.h * box.height;
    if (size <= 0) return;
    const raw = ((row ? e.clientX : e.clientY) - start) / size;
    onRatio(d.splitId, clampRatio(d, raw, size));
  };

  return (
    <div ref={rootRef} className="split-view" hidden={!visible}>
      {panes.map((pane) => {
        const r = rects.get(pane.id);
        if (!r) return null;
        const common = {
          paneId: pane.id,
          adopt: pane.adopt,
          hostId: pane.hostId,
          endpointId: pane.endpointId,
          hostName: pane.title,
          visible,
          focused: focused === pane.id,
          multi: panes.length > 1,
          style: { left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) },
          onFocus: () => onFocusPane(pane.id),
          onSplit: (dir: SplitDir) => onSplitPane(pane.id, dir),
          onClose: () => onClosePane(pane.id),
          onStateChange: (state: TabState) => onPaneState(pane.id, state),
          onConnected,
        };
        return pane.kind === "sftp" ? (
          <SftpPane key={pane.id} {...common} />
        ) : (
          <TerminalPane
            key={pane.id}
            {...common}
            onOpenSftp={(label) => onOpenSftp(pane.id, label)}
          />
        );
      })}
      {dividers.map((d) => {
        const row = d.dir === "row";
        return (
          <div
            key={d.splitId}
            className={`divider divider--${d.dir}`}
            role="separator"
            aria-orientation={row ? "vertical" : "horizontal"}
            aria-label="Redimensionar paneles"
            style={
              row
                ? {
                    left: pct(d.area.x + d.area.w * d.ratio),
                    top: pct(d.area.y),
                    height: pct(d.area.h),
                  }
                : {
                    top: pct(d.area.y + d.area.h * d.ratio),
                    left: pct(d.area.x),
                    width: pct(d.area.w),
                  }
            }
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => drag(e, d)}
            onDoubleClick={() => onRatio(d.splitId, 0.5)}
          />
        );
      })}
    </div>
  );
}
