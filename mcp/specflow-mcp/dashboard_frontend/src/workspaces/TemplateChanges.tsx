import { useMemo, useState } from 'react';
import { diffTemplateLines, type TemplateLineChange } from './template-diff';

function Line({ row }: { row: TemplateLineChange }) {
  return <tr data-change={row.kind}><td className="ws-diff-number">{row.beforeLine}</td><td className="ws-diff-number">{row.afterLine}</td><td className="ws-diff-sign">{row.kind === 'added' ? '+' : row.kind === 'removed' ? '−' : ''}</td><td className="ws-diff-text"><code>{row.text || '\u00a0'}</code></td></tr>;
}
function Context({ rows, leading, trailing }: { rows: TemplateLineChange[]; leading: boolean; trailing: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (rows.length <= 6) return <>{rows.map((row, i) => <Line key={i} row={row}/>)}</>;
  const head = leading ? [] : rows.slice(0, 3);
  const tail = trailing ? [] : rows.slice(-3);
  const hidden = rows.slice(head.length, rows.length - tail.length);
  return <>
    {head.map((row, i) => <Line key={'head-' + i} row={row}/>)}
    <tr className="ws-diff-fold"><td colSpan={4}><button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? 'Hide' : 'Show'} {hidden.length} unchanged lines</button></td></tr>
    {expanded && hidden.map((row, i) => <Line key={'hidden-' + i} row={row}/>)}
    {tail.map((row, i) => <Line key={'tail-' + i} row={row}/>)}
  </>;
}

export function TemplateChanges({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => diffTemplateLines(before, after), [before, after]);
  const groups = useMemo(() => {
    const values: TemplateLineChange[][] = [];
    for (const row of rows) {
      if (values.at(-1)?.[0].kind === row.kind) values[values.length - 1].push(row);
      else values.push([row]);
    }
    return values;
  }, [rows]);
  const added = rows.filter(row => row.kind === 'added').length, removed = rows.filter(row => row.kind === 'removed').length;
  return <>
    <section className="ws-template-changes" aria-label="Template changes">
      <div className="ws-diff-heading"><h3>Changes</h3><span className="ws-diff-added">+{added} added</span><span className="ws-diff-removed">−{removed} removed</span></div>
      {added || removed ? <table aria-label="Line changes"><colgroup><col className="ws-diff-gutter"/><col className="ws-diff-gutter"/><col className="ws-diff-marker"/><col/></colgroup><thead><tr><th>Before</th><th>After</th><th aria-label="Change"/><th>Template Markdown</th></tr></thead><tbody>{groups.map((group, i) => group[0].kind === 'context' ? <Context key={i} rows={group} leading={i === 0} trailing={i === groups.length - 1}/> : group.map((row, j) => <Line key={i + ':' + j} row={row}/>))}</tbody></table> : <p>No text changes.</p>}
    </section>
    <details className="ws-template-full"><summary>View full before and after</summary><div className="ws-template-diff"><section aria-label="Before"><h3>Before</h3><pre tabIndex={0}>{before}</pre></section><section aria-label="After"><h3>After</h3><pre tabIndex={0}>{after}</pre></section></div></details>
  </>;
}
