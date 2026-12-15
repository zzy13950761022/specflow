import { createHash } from 'node:crypto';
import type { DynamicExcerpt, DynamicFragmentSelection } from './schemas.js';

export const EXCERPT_BUDGET = { perDocument: 6000, total: 24_000 } as const;
export interface OriginalFragment { fragmentId: string; heading: string; start: number; end: number; markdown: string }
export interface DynamicIndexedDocument { source: DynamicExcerpt; fragments: OriginalFragment[] }

function originalFragments(identity: string, text: string, digest: string): OriginalFragment[] {
  const fragments: OriginalFragment[] = [];
  let start: number | undefined, end = 0, offset = 0, fence: string | undefined, heading = '', indented = false;
  const flush = () => {
    if (start !== undefined) fragments.push({ fragmentId: identity + ':' + digest + ':' + fragments.length,
      heading, start, end, markdown: text.slice(start, end) });
    start = undefined;
  };
  for (const line of text.split(/(?<=\n)/)) {
    const clean = line.replace(/\r?\n$/, '');
    const marker = clean.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    const codeLine = /^(?: {4}|\t)/.test(clean);
    if (indented && clean.trim() && !codeLine) { flush(); indented = false; }
    if (fence) {
      end = offset + clean.length;
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) { fence = undefined; flush(); }
    } else if (indented && !clean.trim()) { /* Internal blank lines remain inside the original code slice. */ }
    else if (!clean.trim()) flush();
    else if (marker) { flush(); start = offset; end = offset + clean.length; fence = marker[1]; }
    else if (codeLine) { if (!indented) flush(); indented = true; start ??= offset; end = offset + clean.length; }
    else if (/^ {0,3}#{1,6}\s/.test(clean)) { flush(); heading = clean; start = offset; end = offset + clean.length; flush(); }
    else { start ??= offset; end = offset + clean.length; }
    offset += line.length;
  }
  if (fence) throw new Error('Business reference contains an incomplete fenced code block');
  flush();
  return fragments;
}

export function indexDynamicFragments(documents: DynamicExcerpt[]): DynamicIndexedDocument[] {
  const unique = new Map(documents.map(source => [JSON.stringify([source.source.sourceId, source.contentHash, source.markdown]), source]));
  return [...unique.values()].map(source => {
    const text = source.markdown;
    const digest = createHash('sha256').update(JSON.stringify([source.source.sourceId, source.contentHash, source.markdown])).digest('hex').slice(0, 16);
    return { source, fragments: originalFragments(source.source.sourceId, text, digest) };
  });
}

export function extractDynamicFragments(index: DynamicIndexedDocument[],
  choices: DynamicFragmentSelection['fragments']): DynamicExcerpt[] {
  const seen = new Set<string>(), selected = new Map<string, Set<string>>();
  for (const choice of choices) {
    const identity = choice.sourceId + ':' + choice.fragmentId;
    if (seen.has(identity)) throw new Error('Duplicate business reference fragment');
    seen.add(identity);
    if (!index.some(item => item.source.source.sourceId === choice.sourceId &&
      item.fragments.some(fragment => fragment.fragmentId === choice.fragmentId))) {
      throw new Error('Unknown business reference fragment');
    }
    const ids = selected.get(choice.sourceId) ?? new Set<string>();
    ids.add(choice.fragmentId);
    selected.set(choice.sourceId, ids);
  }
  const groups = new Map<string, { source: DynamicExcerpt; pieces: string[] }>();
  for (const item of index) {
    const sourceId = item.source.source.sourceId;
    const ids = selected.get(sourceId); if (!ids) continue;
    const pieces = item.fragments.filter(fragment => ids.has(fragment.fragmentId)).map(fragment => fragment.markdown);
    if (!pieces.length) continue;
    const identity = JSON.stringify([sourceId, item.source.contentHash]);
    const group = groups.get(identity) ?? { source: item.source, pieces: [] };
    for (const piece of pieces) if (!group.pieces.includes(piece)) group.pieces.push(piece);
    groups.set(identity, group);
  }
  let total = 0;
  const lengths = new Map<string, number>(), output: DynamicExcerpt[] = [];
  for (const group of groups.values()) {
    const markdown = group.pieces.join('\n\n');
    const sourceId = group.source.source.sourceId;
    const length = (lengths.get(sourceId) ?? 0) + markdown.length;
    lengths.set(sourceId, length);
    total += markdown.length;
    if (length > EXCERPT_BUDGET.perDocument || total > EXCERPT_BUDGET.total) {
      throw new Error('Business reference fragment selection exceeds excerpt budget');
    }
    output.push({ ...group.source, markdown });
  }
  return output;
}
