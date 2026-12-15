export interface TemplateLineChange {
  kind: 'context' | 'added' | 'removed';
  text: string;
  beforeLine?: number;
  afterLine?: number;
}

/** Preserve exact lines; bound the LCS matrix for heavily rewritten templates. */
export function diffTemplateLines(before: string, after: string): TemplateLineChange[] {
  const oldLines = before ? before.split('\n') : [];
  const newLines = after ? after.split('\n') : [];
  let prefix = 0, suffix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  while (suffix < oldLines.length - prefix && suffix < newLines.length - prefix && oldLines[oldLines.length - suffix - 1] === newLines[newLines.length - suffix - 1]) suffix++;
  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  const rows: TemplateLineChange[] = [];
  const append = (kind: TemplateLineChange['kind'], text: string) => rows.push({ kind, text });
  oldLines.slice(0, prefix).forEach(text => append('context', text));
  const width = newMiddle.length + 1;
  // Large rewrites remain exact, with a nonminimal changed block, rather than
  // allocating an unbounded matrix on the browser's main thread.
  if ((oldMiddle.length + 1) * width > 1_000_000) {
    oldMiddle.forEach(text => append('removed', text));
    newMiddle.forEach(text => append('added', text));
  } else {
    const lengths = new Uint32Array((oldMiddle.length + 1) * width);
    for (let i = oldMiddle.length - 1; i >= 0; i--) for (let j = newMiddle.length - 1; j >= 0; j--) {
      lengths[i * width + j] = oldMiddle[i] === newMiddle[j] ? 1 + lengths[(i + 1) * width + j + 1] : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
    let i = 0, j = 0;
    while (i < oldMiddle.length || j < newMiddle.length) {
      if (i < oldMiddle.length && j < newMiddle.length && oldMiddle[i] === newMiddle[j]) { append('context', oldMiddle[i++]); j++; }
      else if (i < oldMiddle.length && (j === newMiddle.length || lengths[(i + 1) * width + j] >= lengths[i * width + j + 1])) append('removed', oldMiddle[i++]);
      else append('added', newMiddle[j++]);
    }
  }
  oldLines.slice(oldLines.length - suffix).forEach(text => append('context', text));
  let beforeLine = 1, afterLine = 1;
  for (const row of rows) {
    if (row.kind !== 'added') row.beforeLine = beforeLine++;
    if (row.kind !== 'removed') row.afterLine = afterLine++;
  }
  return rows;
}
