import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { HistoryComments } from './HistoryComments';

const item = { id: 'one', type: 'inline' as const, comment: '这个 BO 和需求无关', selectedText: 'BO description',
  submittedRevision: 1, at: '2026-11-25T00:00:00Z', result: '已在 6.2 中移除该 BO 的描述。', resultRevision: 1 };
it('renders a collapsed, read-only history disclosure with the count and per-comment result', () => {
  const html = renderToStaticMarkup(<HistoryComments comments={[item]} />);
  expect(html).toContain('<details'); expect(html).not.toContain(' open');
  expect(html).toContain('History comments · 1'); expect(html).toContain(item.comment); expect(html).toContain(item.result);
  expect(html).toContain('Revision 1'); expect(html).not.toContain('<button'); expect(html).not.toContain('<textarea');
});
it('marks missing results without showing another revision answer', () => {
  const html = renderToStaticMarkup(<HistoryComments comments={[{ ...item, result: undefined, resultRevision: undefined }]} />);
  expect(html).toContain('未返回处理结果'); expect(html).not.toContain(item.result);
});
it('hides history when empty and escapes comments and results as text', () => {
  expect(renderToStaticMarkup(<HistoryComments comments={[]} />)).toBe('');
  const html = renderToStaticMarkup(<HistoryComments comments={[{ ...item, comment: '<script>alert(1)</script>' }]} />);
  expect(html).not.toContain('<script>'); expect(html).toContain('&lt;script&gt;');
});
