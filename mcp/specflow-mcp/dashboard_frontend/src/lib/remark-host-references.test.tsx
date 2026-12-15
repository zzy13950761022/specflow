import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { remarkHideHostReferences } from './remark-host-references';

const marker = '<!-- specflow:references:v1 snapshot=' + 'a'.repeat(64) + ' -->';
it('hides only Host metadata while retaining reference prose, links and other HTML text', () => {
  const source = '# Body\n\n<!-- ordinary user note -->\n\n' + marker + '\n\n### References\n\nSource explanation.\n\n[Example API Guide](https://docs.example.test/guides/example)\n\n<!-- /specflow:references -->';
  const html = renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkHideHostReferences]}>{source}</ReactMarkdown>);
  expect(html).not.toContain('specflow:references'); expect(html).not.toContain('a'.repeat(64));
  expect(html).toContain('<h3>References</h3>'); expect(html).toContain('Source explanation.');
  expect(html).toContain('href="https://docs.example.test/guides/example"'); expect(html).toContain('ordinary user note');
});
it('keeps code examples visible and source positions unchanged for review annotations', () => {
  const tree = { type: 'root', children: [{ type: 'html', value: marker }, { type: 'paragraph', position: { start: { offset: 120 }, end: { offset: 145 } }, children: [{ type: 'text', value: 'Review this paragraph' }] }] };
  const paragraph = tree.children[1];
  remarkHideHostReferences()(tree);
  expect(tree.children).toEqual([paragraph]); expect(tree.children[0].position?.start.offset).toBe(120);
  const source = '~~~html\n' + marker + '\n~~~';
  expect(renderToStaticMarkup(<ReactMarkdown remarkPlugins={[remarkHideHostReferences]}>{source}</ReactMarkdown>)).toContain('specflow:references');
});
