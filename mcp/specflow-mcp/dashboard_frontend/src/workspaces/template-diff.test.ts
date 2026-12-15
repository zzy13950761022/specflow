import { describe, expect, it } from 'vitest';
import { diffTemplateLines } from './template-diff';

describe('template line comparison', () => {
  it('aligns context and labels changed lines with their original numbers', () => {
    expect(diffTemplateLines('Heading\nOld rule\nFooter', 'Heading\nNew rule\nFooter')).toEqual([
      { kind: 'context', text: 'Heading', beforeLine: 1, afterLine: 1 },
      { kind: 'removed', text: 'Old rule', beforeLine: 2 },
      { kind: 'added', text: 'New rule', afterLine: 2 },
      { kind: 'context', text: 'Footer', beforeLine: 3, afterLine: 3 },
    ]);
  });
  it('retains repeated lines, blank lines, Unicode and final newline changes', () => {
    for (const [before, after] of [['', 'New'], ['Old', ''], ['A\nA\nB', 'A\nB\nA'], ['界\n\n{{title}}\n', '界\nChanged\n{{title}}'], ['same', 'same\n']]) {
      const rows = diffTemplateLines(before, after);
      expect(rows.filter(row => row.kind !== 'added').map(row => row.text).join('\n')).toBe(before);
      expect(rows.filter(row => row.kind !== 'removed').map(row => row.text).join('\n')).toBe(after);
    }
  });
  it('keeps the unchanged middle between separate edits', () => {
    const rows = diffTemplateLines('A\nB\nC\nD\nE', 'A\nNew B\nC\nNew D\nE');
    expect(rows.filter(row => row.kind === 'context').map(row => row.text)).toEqual(['A', 'C', 'E']);
    expect(rows.filter(row => row.kind === 'removed')).toHaveLength(2);
  });
  it('bounds work for a large rewrite while preserving both documents', () => {
    const before = Array.from({ length: 3000 }, (_, i) => 'Old ' + i).join('\n');
    const after = Array.from({ length: 3000 }, (_, i) => 'New ' + i).join('\n');
    const rows = diffTemplateLines(before, after);
    expect(rows.filter(row => row.kind === 'removed').map(row => row.text).join('\n')).toBe(before);
    expect(rows.filter(row => row.kind === 'added').map(row => row.text).join('\n')).toBe(after);
  });
});
