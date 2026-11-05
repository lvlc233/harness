import type { Visit } from "./types";

/** An entry path is loop-free; selecting an earlier stop returns to that stop. */
export function compactVisits(visits: Visit[]): Visit[] {
  let path: Visit[] = [];
  for (const visit of visits) {
    const previous = path.findIndex((item) => item.boxId === visit.boxId);
    if (previous >= 0) path = path.slice(0, previous);
    path.push({ ...visit });
  }
  return path.slice(-40);
}
