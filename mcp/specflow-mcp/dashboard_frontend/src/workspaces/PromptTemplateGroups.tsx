import type { ReactNode } from 'react';
import type { StageId } from '../types';

const categories: Array<{ title: string | null; stages: readonly StageId[] }> = [
  { title: null, stages: ['spec', 'requirements'] },
  { title: 'DEV', stages: ['design', 'develop', 'test', 'build', 'deploy', 'ops'] },
  { title: 'E2E Test', stages: ['e2e_design'] },
];

/** Grouping changes presentation only; each existing editor retains its stage key. */
export function PromptTemplateGroups<T extends { stageId: StageId }>({ templates, renderTemplate }: {
  templates: T[];
  renderTemplate(template: T): ReactNode;
}) {
  return <>{categories.map((category, index) => {
    const rows = category.stages.flatMap(id => templates.filter(template => template.stageId === id));
    if (!rows.length) return null;
    return <section className="ws-prompt-category" key={index} aria-labelledby={category.title ? 'prompt-category-' + index : undefined}>
      {category.title && <h2 id={'prompt-category-' + index}>{category.title}</h2>}
      <div className="glass ws-prompts-list">{rows.map(renderTemplate)}</div>
    </section>;
  })}</>;
}
