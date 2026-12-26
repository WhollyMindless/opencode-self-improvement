import type {
  BlockedRow,
  StatusPayload,
} from "opencode-self-improvement/status";

// A session can change during either file read, even A -> B -> A.
export function createStatusRefresh(view: {
  read: (sid?: string) => Promise<StatusPayload | null>;
  readBlocked: (sid?: string) => Promise<BlockedRow[]>;
  status: (snapshot: StatusPayload | null) => void;
  storeSize: (active: number | undefined) => void;
  blocked: (rows: BlockedRow[], sid?: string) => void;
  clearBlocked: () => void;
}) {
  let active: string | undefined;
  let generation = 0;
  async function refresh() {
    const sid = active;
    const request = ++generation;
    const snapshot = await view.read(sid);
    if (request !== generation) return;
    // The global snapshot supplies only the home footer's store count.
    if (!sid) view.storeSize(snapshot?.store.active);
    else view.status(snapshot?.sessionID === sid ? snapshot : null);
    const rows = await view.readBlocked(sid);
    if (request === generation) view.blocked(rows, sid);
  }
  function select(sid?: string) {
    if (active === sid) return;
    active = sid;
    view.status(null);
    view.clearBlocked();
    return refresh();
  }
  return {
    refresh,
    select,
    dispose: () => {
      generation++;
    },
  };
}
