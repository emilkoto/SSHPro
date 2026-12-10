// Una pestaña que pasa de una ventana a otra: qué se entrega y cómo se recoge.
//
// La ventana de origen suelta cada panel (su sesión sigue viva en el núcleo) y
// reúne una `TabTransfer`; la de destino monta los paneles a partir de ella.
import type { Id, SessionKind } from "./ipc";
import type { LayoutNode, PaneId } from "./layout";
import type { SessionSnapshot, TabState } from "./useSession";

export type PaneSnapshot = {
  /** null: la sesión no llegó a abrirse; el panel empieza de cero en la otra ventana. */
  session: SessionSnapshot | null;
  /** Pantalla e historial del terminal, como secuencias de escape que lo reconstruyen. */
  terminal?: { cols: number; rows: number; screen: string };
  sftp?: { home: string | null; path: string | null; ready: boolean };
};

export type TransferPane = {
  id: PaneId;
  kind: SessionKind;
  hostId: Id;
  endpointId: Id | null;
  title: string;
  state: TabState;
  snapshot: PaneSnapshot;
};

export type TabTransfer = {
  kind: "sshpro.tab";
  layout: LayoutNode;
  focused: PaneId;
  panes: TransferPane[];
};

export function isTabTransfer(value: unknown): value is TabTransfer {
  const v = value as Partial<TabTransfer> | null;
  return (
    typeof v === "object" &&
    v !== null &&
    v.kind === "sshpro.tab" &&
    typeof v.layout === "object" &&
    Array.isArray(v.panes) &&
    v.panes.length > 0
  );
}

// Los paneles montados en esta ventana, para poder soltarlos desde fuera.
const mounted = new Map<PaneId, () => Promise<PaneSnapshot>>();

/** Lo llama cada panel al montarse; devuelve cómo darse de baja. */
export function registerPane(id: PaneId, detach: () => Promise<PaneSnapshot>): () => void {
  mounted.set(id, detach);
  return () => {
    if (mounted.get(id) === detach) mounted.delete(id);
  };
}

/** Suelta un panel. Si algo falla, el panel empieza de cero en el destino. */
export async function detachPane(id: PaneId): Promise<PaneSnapshot> {
  try {
    return (await mounted.get(id)?.()) ?? { session: null };
  } catch {
    return { session: null };
  }
}
