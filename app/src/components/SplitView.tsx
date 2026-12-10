import { useMemo, type MouseEvent, type PointerEvent, type Ref } from "react";
import {
  clampRatio,
  computeLayout,
  type Divider,
  type PaneId,
  type SplitDir,
} from "../layout";
import { t } from "../i18n";
import type { Pane, Tab } from "../tabs";
import { SftpPane } from "./SftpPane";
import { TerminalPane, type TabState } from "./TerminalPane";

type Props = {
  tabs: Tab[];
  /** Pestaña a la vista; null = vista de hosts (no se ve ningún panel). */
  activeKey: string | null;
  rootRef: Ref<HTMLDivElement>;
  onFocusPane: (pane: PaneId) => void;
  onSplitPane: (pane: PaneId, dir: SplitDir) => void;
  onClosePane: (pane: PaneId) => void;
  /** Abre un panel SFTP junto al terminal `pane`, por el endpoint con esa etiqueta. */
  onOpenSftp: (pane: PaneId, endpointLabel: string | null) => void;
  onRatio: (splitId: string, ratio: number) => void;
  onPaneState: (pane: PaneId, state: TabState) => void;
  onConnected: () => void;
  /** Puntero pulsado en la cabecera de un panel: puede empezar a arrastrarlo. */
  onHeadPointerDown: (e: PointerEvent, pane: Pane) => void;
  onHeadMenu: (e: MouseEvent, pane: Pane) => void;
};

const pct = (v: number) => `${v * 100}%`;
/** Orden de creación de un panel (`p12` → 12). */
const sequence = (pane: Pane) => Number(pane.id.slice(1));

/**
 * Los paneles de TODAS las pestañas, en una sola lista plana con clave por panel y en orden
 * de creación. Cada uno se coloca con la distribución de su pestaña y solo se ven los de la
 * pestaña activa. Así, mover un panel —dentro de su pestaña o a otra— solo le cambia la
 * posición: su componente no se desmonta ni cambia de sitio en el DOM, y conserva la sesión,
 * el terminal con su historial y el estado de SFTP.
 */
export function SplitView({
  tabs,
  activeKey,
  rootRef,
  onFocusPane,
  onSplitPane,
  onClosePane,
  onOpenSftp,
  onRatio,
  onPaneState,
  onConnected,
  onHeadPointerDown,
  onHeadMenu,
}: Props) {
  const layouts = useMemo(
    () => new Map(tabs.map((tab) => [tab.key, computeLayout(tab.layout)])),
    [tabs],
  );
  const placed = useMemo(
    () =>
      tabs
        .flatMap((tab) => tab.panes.map((pane) => ({ tab, pane })))
        .sort((a, b) => sequence(a.pane) - sequence(b.pane)),
    [tabs],
  );
  const dividers = (activeKey !== null && layouts.get(activeKey)?.dividers) || [];

  const drag = (e: PointerEvent, d: Divider) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
    const box = e.currentTarget.parentElement?.getBoundingClientRect();
    if (!box) return;
    const row = d.dir === "row";
    const start = row ? box.left + d.area.x * box.width : box.top + d.area.y * box.height;
    const size = row ? d.area.w * box.width : d.area.h * box.height;
    if (size <= 0) return;
    const raw = ((row ? e.clientX : e.clientY) - start) / size;
    onRatio(d.splitId, clampRatio(d, raw, size));
  };

  return (
    <div ref={rootRef} className="split-view" hidden={activeKey === null}>
      {placed.map(({ tab, pane }) => {
        const r = layouts.get(tab.key)?.rects.get(pane.id);
        if (!r) return null;
        const visible = tab.key === activeKey;
        const common = {
          hostId: pane.hostId,
          endpointId: pane.endpointId,
          hostName: pane.title,
          visible,
          focused: tab.focused === pane.id,
          multi: tab.panes.length > 1,
          style: {
            left: pct(r.x),
            top: pct(r.y),
            width: pct(r.w),
            height: pct(r.h),
            // Los paneles de las demás pestañas siguen montados, sin pintarse.
            display: visible ? undefined : "none",
          },
          onFocus: () => onFocusPane(pane.id),
          onSplit: (dir: SplitDir) => onSplitPane(pane.id, dir),
          onClose: () => onClosePane(pane.id),
          onStateChange: (state: TabState) => onPaneState(pane.id, state),
          onConnected,
          onHeadPointerDown: (e: PointerEvent) => onHeadPointerDown(e, pane),
          onHeadMenu: (e: MouseEvent) => onHeadMenu(e, pane),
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
            aria-label={t("split.resize")}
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
