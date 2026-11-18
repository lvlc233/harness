import type { ServerResponse } from "node:http";
import type { RunEvent } from "../src/domain/harness";

/** The connection retains a cursor, never a copy of the run's pending events. */
export function streamEventRows<Cursor, Row>(
  res: ServerResponse,
  after: Cursor,
  read: (after: Cursor) => { events: Row[]; terminal: boolean },
  subscribe: (wake: () => void) => () => void,
  rowCursor: (row: Row) => Cursor,
) {
  let cursor = after;
  let blocked = false;
  let closed = false;
  let scheduled: NodeJS.Immediate | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let unsubscribe = () => {};
  const cleanup = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    clearInterval(heartbeat);
    clearTimeout(deadline);
    if (scheduled) clearImmediate(scheduled);
    res.off("drain", drain);
  };
  const write = (line: string) => {
    if (res.write(line)) return;
    blocked = true;
    deadline = setTimeout(() => res.destroy(), 30000);
    deadline.unref();
  };
  const pump = () => {
    scheduled = undefined;
    if (closed || blocked || res.destroyed) return;
    let batch: ReturnType<typeof read>;
    try { batch = read(cursor); }
    catch { cleanup(); res.destroy(); return; }
    try {
      for (const row of batch.events) {
        write(JSON.stringify(row) + "\n");
        cursor = rowCursor(row);
        if (blocked) return;
      }
    } catch { cleanup(); res.destroy(); return; }
    if (batch.events.length) wake();
    else if (batch.terminal) {
      cleanup();
      res.end();
    }
  };
  const wake = () => {
    if (!closed && !blocked && !scheduled) scheduled = setImmediate(pump);
  };
  const drain = () => {
    blocked = false;
    clearTimeout(deadline);
    wake();
  };
  const heartbeat = setInterval(() => {
    if (!closed && !blocked && !scheduled && !res.destroyed) {
      try { write("\n"); } catch { cleanup(); res.destroy(); }
    }
  }, 15000);
  heartbeat.unref();
  res.on("close", cleanup);
  res.on("error", cleanup);
  res.on("drain", drain);
  try { unsubscribe = subscribe(wake); }
  catch { cleanup(); res.destroy(); return; }
  wake();
}

export function streamRunEvents(
  res: ServerResponse,
  after: number,
  read: (after: number) => { events: RunEvent[]; terminal: boolean },
  subscribe: (wake: () => void) => () => void,
) {
  streamEventRows(res, after, read, subscribe, row => row.seq);
}
