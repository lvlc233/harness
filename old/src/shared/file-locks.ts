const pending = new Map<string, Promise<void>>();

/** Serialize project-owned writes across independent runs; external editors remain external. */
export async function withFileLock<T>(
  path: string,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  const previous = pending.get(key) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>((accept) => {
    release = accept;
  });
  // A cancelled waiter still follows its predecessor, so later writers cannot
  // overtake the operation that currently owns the file.
  const current = previous.then(() => turn);
  pending.set(key, current);
  void current.then(() => {
    if (pending.get(key) === current) pending.delete(key);
  });
  let abort: (() => void) | undefined;
  try {
    if (signal) {
      await new Promise<void>((accept, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        previous.then(accept);
      });
      signal.throwIfAborted();
    } else await previous;
    return await action();
  } finally {
    if (abort) signal!.removeEventListener("abort", abort);
    release();
  }
}
