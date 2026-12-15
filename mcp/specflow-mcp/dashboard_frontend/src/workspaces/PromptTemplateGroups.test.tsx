import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PromptTemplateGroups } from './PromptTemplateGroups';

describe('prompt template categories', () => {
  it('keeps shared first without a heading and groups Dev before E2E', () => {
    const templates = ['e2e_design', 'ops', 'spec', 'requirements', 'design', 'develop', 'test', 'build', 'deploy'].map(stageId => ({ stageId }));
    const html = renderToStaticMarkup(<PromptTemplateGroups templates={templates as any} renderTemplate={template => <article key={template.stageId}>{template.stageId}</article>} />);
    expect(html).not.toContain('<h2>Shared</h2>');
    expect(html).toContain('>DEV</h2>'); expect(html).toContain('>E2E Test</h2>');
    const ordered = ['spec', 'requirements', 'DEV', 'design', 'develop', 'test', 'build', 'deploy', 'ops', 'E2E Test', 'e2e_design'];
    let previous = -1;
    for (const label of ordered) { const position = html.indexOf('>' + label + '<'); expect(position).toBeGreaterThan(previous); previous = position; }
  });
});
