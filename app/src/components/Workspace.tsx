// El área de trabajo: los grupos de pestañas en pantalla dividida, cada uno con
// su barra, y los paneles de sesión. Una pestaña se arrastra a otra barra, al
// borde de un grupo (para ponerla al lado o debajo) o fuera de la ventana.
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { t, type PlainKey } from "../i18n";
import type { ScreenPoint } from "../ipc";
import { IconClose, IconGrid, IconPlus, IconSftp } from "../icons";
import {
  clampRatio,
  computeLayout,
  type Divider,
  type PaneId,
  type Rect,
  type SplitDir,
} from "../layout";
import { SHORTCUT_LABEL } from "../shortcuts";
import type { TabState } from "../useSession";
import {
  firstGroupId,
  groupOf,
  type GroupId,
  type Place,
  type Side,
  type Workspace as WorkspaceState,
} from "../workspace";
import { SftpPane } from "./SftpPane";
import { TerminalPane } from "./TerminalPane";

type Props = {
  ws: WorkspaceState;
  /** La vista "Hosts": ocupa el primer grupo cuando no enseña ninguna pestaña. */
  home: ReactNode;
  /** Una pestaña arrastrada desde otra ventana está sobre la parte de arriba de esta. */
  dropTarget: boolean;
  onActivate: (group: GroupId, pane: PaneId | null) => void;
  onFocusGroup: (group: GroupId) => void;
  onClose: (pane: PaneId) => void;
  onMove: (pane: PaneId, place: Place) => void;
  /** Abre el buscador de hosts para una pestaña nueva en ese grupo. */
  onNewTab: (group: GroupId) => void;
  onTabMenu: (pane: PaneId, e: MouseEvent) => void;
  /** La pestaña se soltó fuera de la ventana, en ese punto de la pantalla. */
  onDropOutside: (pane: PaneId, point: ScreenPoint) => void;
  /** Se está arrastrando fuera de la ventana; null cuando vuelve o se cancela. */
  onDragOutside: (point: ScreenPoint | null) => void;
  onSplit: (pane: PaneId, dir: SplitDir) => void;
  /** Abre el SFTP del mismo host al lado del terminal `pane`, por el endpoint con esa etiqueta. */
  onOpenSftp: (pane: PaneId, endpointLabel: string | null) => void;
  onRatio: (splitId: string, ratio: number) => void;
  onPaneState: (pane: PaneId, state: TabState) => void;
  onConnected: () => void;
};

const STATE_LABEL: Record<TabState, PlainKey> = {
  connecting: "app.state.connecting",
  attention: "app.state.attention",
  connected: "app.state.connected",
  closed: "app.state.closed",
};

/** Alto de la barra de pestañas de un grupo (en styles.css: `.tabbar`). */
const BAR = 40;
/** Píxeles que hay que mover el puntero para que un clic pase a ser un arrastre. */
const DRAG_START = 6;
/** Franja del borde de un grupo, como fracción, en la que soltar lo parte hacia ese lado. */
const EDGE = 0.28;
/** Cada cuánto se avisa de por dónde va un arrastre fuera de la ventana. */
const OUTSIDE_INTERVAL = 80;

const pct = (v: number) => `${v * 100}%`;
const barStyle = (r: Rect): CSSProperties => ({ left: pct(r.x), top: pct(r.y), width: pct(r.w) });
const bodyStyle = (r: Rect): CSSProperties => ({
  left: pct(r.x),
  top: `calc(${pct(r.y)} + ${BAR}px)`,
  width: pct(r.w),
  height: `calc(${pct(r.h)} - ${BAR}px)`,
});

/** Dónde caería la pestaña arrastrada. */
type Drop =
  | { kind: "bar"; group: GroupId; index: number; x: number }
  | { kind: "zone"; group: GroupId; zone: Side | "center" }
  | { kind: "outside" };

type Drag = { pane: PaneId; x: number; y: number; drop: Drop | null };

/** Rectángulo (fracciones del cuerpo del grupo) que se ilumina para cada zona. */
const ZONE: Record<Side | "center", CSSProperties> = {
  center: { inset: 0 },
  left: { left: 0, top: 0, bottom: 0, width: "50%" },
  right: { right: 0, top: 0, bottom: 0, width: "50%" },
  top: { left: 0, right: 0, top: 0, height: "50%" },
  bottom: { left: 0, right: 0, bottom: 0, height: "50%" },
};

export function Workspace({
  ws,
  home,
  dropTarget,
  onActivate,
  onFocusGroup,
  onClose,
  onMove,
  onNewTab,
  onTabMenu,
  onDropOutside,
  onDragOutside,
  onSplit,
  onOpenSftp,
  onRatio,
  onPaneState,
  onConnected,
}: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const { rects, dividers } = useMemo(() => computeLayout(ws.layout), [ws.layout]);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** El clic que sigue a soltar un arrastre no debe seleccionar nada. */
  const swallowClick = useRef(false);
  const stopDrag = useRef<(() => void) | null>(null);
  const live = useRef({ ws, rects, onMove, onDropOutside, onDragOutside });
  live.current = { ws, rects, onMove, onDropOutside, onDragOutside };

  useEffect(() => () => stopDrag.current?.(), []);

  const first = firstGroupId(ws);
  const multi = ws.groups.length > 1;
  const paneById = useMemo(() => new Map(ws.panes.map((p) => [p.id, p])), [ws.panes]);

  const resize = (e: PointerEvent, d: Divider) => {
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

  /** Qué hay bajo el puntero mientras se arrastra `pane`. */
  const dropAt = (pane: PaneId, x: number, y: number): Drop | null => {
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
      return { kind: "outside" };
    }
    const root = rootRef.current;
    const box = root?.getBoundingClientRect();
    if (!root || !box) return null;
    const { ws: now, rects: where } = live.current;
    const from = groupOf(now, pane);
    for (const group of now.groups) {
      const r = where.get(group.id);
      if (!r) continue;
      const left = box.left + r.x * box.width;
      const top = box.top + r.y * box.height;
      const width = r.w * box.width;
      const height = r.h * box.height;
      if (x < left || x >= left + width || y < top || y >= top + height) continue;

      if (y < top + BAR) {
        // En la barra: entre qué dos pestañas.
        const tabs = [
          ...root.querySelectorAll<HTMLElement>(`[data-bar="${group.id}"] [data-tab]`),
        ].map((el) => el.getBoundingClientRect());
        let index = tabs.findIndex((t) => x < t.left + t.width / 2);
        if (index < 0) index = tabs.length;
        const edge =
          index < tabs.length
            ? tabs[index].left
            : (tabs[tabs.length - 1]?.right ??
              root.querySelector(`[data-bar="${group.id}"]`)?.getBoundingClientRect().left ??
              left);
        return { kind: "bar", group: group.id, index, x: edge - box.left };
      }

      const fx = (x - left) / width;
      const fy = (y - top - BAR) / Math.max(1, height - BAR);
      const near: [number, Side][] = [
        [fx, "left"],
        [1 - fx, "right"],
        [fy, "top"],
        [1 - fy, "bottom"],
      ];
      near.sort((a, b) => a[0] - b[0]);
      const zone = near[0][0] < EDGE ? near[0][1] : "center";
      // Soltarla donde ya está, o partir un grupo que solo la tiene a ella, no haría nada.
      if (from?.id === group.id && (zone === "center" || from.tabs.length === 1)) return null;
      return { kind: "zone", group: group.id, zone };
    }
    return null; // sobre la barra lateral u otro sitio que no es un grupo
  };

  const startDrag = (e: PointerEvent<HTMLElement>, pane: PaneId) => {
    if (e.button !== 0 || (e.target as Element).closest(".tab__close")) return;
    stopDrag.current?.();
    const tab = e.currentTarget;
    const pointer = e.pointerId;
    const origin = { x: e.clientX, y: e.clientY };
    let dragging = false;
    let outside = false;
    let lastReport = 0;
    let drop: Drop | null = null;

    const stop = () => {
      window.removeEventListener("pointermove", onMovePointer);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey, true);
      if (tab.isConnected && tab.hasPointerCapture(pointer)) tab.releasePointerCapture(pointer);
      stopDrag.current = null;
      setDrag(null);
    };

    const cancel = () => {
      stop();
      if (outside) live.current.onDragOutside(null);
    };

    const onMovePointer = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      if (!dragging) {
        if (Math.hypot(ev.clientX - origin.x, ev.clientY - origin.y) < DRAG_START) return;
        dragging = true;
        // Con la captura, los eventos siguen llegando con el puntero fuera de la ventana.
        try {
          tab.setPointerCapture(pointer);
        } catch {
          /* el puntero ya se soltó */
        }
      }
      drop = dropAt(pane, ev.clientX, ev.clientY);
      setDrag({ pane, x: ev.clientX, y: ev.clientY, drop });

      if (drop?.kind === "outside") {
        outside = true;
        const now = performance.now();
        if (now - lastReport >= OUTSIDE_INTERVAL) {
          lastReport = now;
          live.current.onDragOutside({ x: ev.screenX, y: ev.screenY });
        }
      } else if (outside) {
        outside = false;
        live.current.onDragOutside(null);
      }
    };

    const onUp = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      const target = dragging ? dropAt(pane, ev.clientX, ev.clientY) : null;
      const wasOutside = outside;
      stop();
      if (!dragging) return;
      swallowClick.current = true;
      window.setTimeout(() => (swallowClick.current = false), 0);
      const { onMove: move, onDropOutside: dropOutside, onDragOutside: dragOutside } = live.current;
      if (target?.kind === "outside") {
        dropOutside(pane, { x: ev.screenX, y: ev.screenY });
        return;
      }
      if (wasOutside) dragOutside(null);
      if (target?.kind === "bar") move(pane, { group: target.group, index: target.index });
      else if (target?.kind === "zone") {
        move(
          pane,
          target.zone === "center"
            ? { group: target.group }
            : { group: target.group, side: target.zone },
        );
      }
    };

    const onCancel = (ev: globalThis.PointerEvent) => {
      if (ev.pointerId === pointer) cancel();
    };

    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !dragging) return;
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    };

    window.addEventListener("pointermove", onMovePointer);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
    stopDrag.current = stop;
  };

  const dragged = drag ? paneById.get(drag.pane) : undefined;
  const drop = drag?.drop ?? null;
  const zoneRect = drop?.kind === "zone" ? rects.get(drop.group) : undefined;
  const barRect = drop?.kind === "bar" ? rects.get(drop.group) : undefined;

  return (
    <div
      ref={rootRef}
      className={`workspace${drag ? " is-dragging" : ""}`}
      onClickCapture={(e) => {
        if (!swallowClick.current) return;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {ws.groups.map((group) => {
        const r = rects.get(group.id);
        if (!r) return null;
        const unfocused = multi && ws.focused !== group.id;
        const incoming = dropTarget && r.y === 0;
        return (
          <div
            key={group.id}
            data-bar={group.id}
            className={`tabbar${unfocused ? " is-unfocused" : ""}${r.x > 0 ? " has-left" : ""}${incoming ? " is-drop-target" : ""}`}
            style={barStyle(r)}
            role="tablist"
            aria-label={t("app.sessions")}
            onMouseDownCapture={() => onFocusGroup(group.id)}
          >
            {group.id === first && (
              <button
                role="tab"
                aria-selected={group.active === null}
                className={`tab tab--home${group.active === null ? " is-active" : ""}`}
                title={t("tabs.allHosts")}
                onClick={() => onActivate(group.id, null)}
              >
                <IconGrid /> {t("common.hosts")}
              </button>
            )}
            {group.tabs.map((id) => {
              const pane = paneById.get(id);
              if (!pane) return null;
              const active = group.active === id;
              const sftp = pane.kind === "sftp";
              return (
                <div
                  key={id}
                  data-tab={id}
                  className={`tab${active ? " is-active" : ""}${drag?.pane === id ? " is-dragging" : ""}`}
                  onPointerDown={(e) => startDrag(e, id)}
                  onContextMenu={(e) => onTabMenu(id, e)}
                  onAuxClick={(e) => {
                    if (e.button === 1) onClose(id);
                  }}
                >
                  <button
                    role="tab"
                    aria-selected={active}
                    className="tab__select"
                    title={`${pane.title}${sftp ? " (SFTP)" : ""} — ${t(STATE_LABEL[pane.state])}`}
                    onClick={() => onActivate(group.id, id)}
                  >
                    <span className={`dot dot--${pane.state}`} aria-hidden="true" />
                    {sftp && (
                      <span className="tab__kind">
                        <IconSftp size={14} />
                        <span className="sr-only">SFTP: </span>
                      </span>
                    )}
                    <span className="tab__title">{pane.title}</span>
                    <span className="sr-only"> ({t(STATE_LABEL[pane.state])})</span>
                  </button>
                  <button
                    className="icon-btn tab__close"
                    aria-label={t("app.closeTab", { title: pane.title })}
                    title={t("tabs.closeHint", { shortcut: SHORTCUT_LABEL.closeTab })}
                    onClick={() => onClose(id)}
                  >
                    <IconClose size={12} />
                  </button>
                </div>
              );
            })}
            <button
              className="icon-btn tabbar__new"
              aria-label={t("app.newTab")}
              title={t("app.newTabHint", { shortcut: SHORTCUT_LABEL.newTab })}
              onClick={() => onNewTab(group.id)}
            >
              <IconPlus size={14} />
            </button>
            {incoming && <div className="tabbar__drop">{t("tabs.dropHere")}</div>}
          </div>
        );
      })}

      {(() => {
        const group = ws.groups.find((g) => g.id === first);
        const r = rects.get(first);
        if (!group || !r) return null;
        return (
          <div
            className="group-home"
            style={bodyStyle(r)}
            hidden={group.active !== null}
            onMouseDownCapture={() => onFocusGroup(first)}
          >
            {home}
          </div>
        );
      })()}

      {ws.panes.map((pane) => {
        const group = groupOf(ws, pane.id);
        const r = group && rects.get(group.id);
        if (!group || !r) return null;
        const visible = group.active === pane.id;
        const common = {
          paneId: pane.id,
          adopt: pane.adopt,
          hostId: pane.hostId,
          endpointId: pane.endpointId,
          hostName: pane.title,
          visible,
          focused: ws.focused === group.id,
          multi,
          style: visible ? bodyStyle(r) : { display: "none" },
          onFocus: () => onFocusGroup(group.id),
          onSplit: (dir: SplitDir) => onSplit(pane.id, dir),
          onClose: () => onClose(pane.id),
          onStateChange: (state: TabState) => onPaneState(pane.id, state),
          onConnected,
          // La cabecera del panel se arrastra y tiene el mismo menú que su pestaña.
          onHeadPointerDown: (e: PointerEvent) => startDrag(e as PointerEvent<HTMLElement>, pane.id),
          onHeadMenu: (e: MouseEvent) => onTabMenu(pane.id, e),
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
            aria-label={t("tabs.resize")}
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
            onPointerMove={(e) => resize(e, d)}
            onDoubleClick={() => onRatio(d.splitId, 0.5)}
          />
        );
      })}

      {/* Mientras se arrastra: dónde caería la pestaña. */}
      {drop?.kind === "zone" && zoneRect && (
        <div className="drop-area" style={bodyStyle(zoneRect)}>
          <div className="drop-area__zone" style={ZONE[drop.zone]} />
        </div>
      )}
      {drop?.kind === "bar" && barRect && (
        <div
          className="drop-mark"
          style={{ left: drop.x, top: `calc(${pct(barRect.y)} + 4px)`, height: BAR - 8 }}
        />
      )}
      {drag && dragged && (
        <div className="tab-ghost" style={{ left: drag.x + 14, top: drag.y + 16 }} aria-hidden="true">
          <span className={`dot dot--${dragged.state}`} />
          <span className="tab-ghost__title">{dragged.title}</span>
          {drop?.kind === "outside" && (
            <span className="tab-ghost__hint">{t("tabs.dropOutside")}</span>
          )}
        </div>
      )}
    </div>
  );
}
