const pending = new Map<string, Promise<void>>();

/** Serialize project-owned writes across independent runs; external editors remain external. */
export async function withFileLock<T>(
  path: string,
  action: () => Promise<T>,
): Promise<T> {
  const key = process.platform === "win32" ? path.toLowerCase() : path;
  const previous = pending.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((accept) => {
    release = accept;
  });
  pending.set(key, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (pending.get(key) === current) pending.delete(key);
  }
}
