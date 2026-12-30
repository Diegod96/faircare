/**
 * Orders text by UTF-8 bytes, as DuckDB does, so results never depend on the host's locale.
 * Code points sort like UTF-8 bytes; `<` and a bare sort() compare UTF-16 units and do not.
 */
export function compareText(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const difference = (a.codePointAt(i) as number) - (b.codePointAt(i) as number);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}
