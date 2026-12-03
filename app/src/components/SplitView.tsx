import { useMemo, useRef, type PointerEvent } from "react";
import type { Id } from "../ipc";
import {
  clampRatio,
  computeLayout,
  type Divider,
  type LayoutNode,
  type PaneId,
  type SplitDir,
} from "../layout";
import { TerminalPane, type TabState } from "./TerminalPane";

export type Pane = {
  id: PaneId;
  hostId: Id;
  endpointId: Id | null;
  title: string;
  state: TabState;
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
        return (
          <TerminalPane
            key={pane.id}
            hostId={pane.hostId}
            endpointId={pane.endpointId}
            hostName={pane.title}
            visible={visible}
            focused={focused === pane.id}
            multi={panes.length > 1}
            style={{ left: pct(r.x), top: pct(r.y), width: pct(r.w), height: pct(r.h) }}
            onFocus={() => onFocusPane(pane.id)}
            onSplit={(dir) => onSplitPane(pane.id, dir)}
            onClose={() => onClosePane(pane.id)}
            onStateChange={(state) => onPaneState(pane.id, state)}
            onConnected={onConnected}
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
