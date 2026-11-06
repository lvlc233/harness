export function outputPreview(text: string) {
  const lineCount = text.split("\n", 402).length;
  if (text.length <= 24000 && Buffer.byteLength(text, "utf8") <= 48000 && lineCount <= 400) return undefined;
  const head = text.slice(0, 12000).split("\n").slice(0, 150).join("\n");
  const tail = text.slice(-3000).split("\n").slice(-50).join("\n");
  return { head, tail, nextOffset: head.length };
}
