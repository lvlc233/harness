import { stripVTControlCharacters } from "node:util";

/** Human-facing output only; raw protocol records retain their original text. */
export function terminalText(value: string): string {
  return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}
