import type { ReferenceSnapshot } from './schemas.js';
import { snapshotReferences, type AnyReferenceSnapshot } from './snapshot-material.js';
import { parseDocumentSource, type SourceIdentity } from './source.js';
import { emptyReferenceStatus, referenceRetrievalStatus } from './reference-status.js';

export interface SnapshotRecord<T extends AnyReferenceSnapshot = ReferenceSnapshot> { hash: string; snapshot: T }
export interface ParsedReferenceLink { title: string; url: string; source: SourceIdentity }
export interface ParsedReferences { body: string; hash?: string; links: ParsedReferenceLink[] }
const endMarker = '<!-- /specflow:references -->';
function outsideCode(content: string): string {
  let fence: string | undefined;
  const mask = (text: string) => text.replace(/[^\n\r]/g, ' ');
  return content.split('\n').map(line => {
    const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return mask(line);
    }
    if (marker) { fence = marker[1]; return mask(line); }
    return line;
  }).join('\n').replace(/(\x60+)[\s\S]*?\1/g, mask);
}
export function parseReferences(content: string): ParsedReferences {
  if (!content.includes('specflow:references')) return { body: content, links: [] };
  const scanned = outsideCode(content);
  if (!/^<!--\s*\/?specflow:references/m.test(scanned)) return { body: content, links: [] };
  const starts = [...scanned.matchAll(/^<!-- specflow:references:v1 snapshot=([a-f0-9]{64}) -->$/gm)];
  const ends = [...scanned.matchAll(/^<!-- \/specflow:references -->$/gm)];
  if (starts.length !== 1 || ends.length !== 1 || starts[0].index! >= ends[0].index! || content.slice(ends[0].index! + endMarker.length).trim()) throw new Error('Invalid Host reference boundary');
  const section = content.slice(starts[0].index!, ends[0].index!);
  if ((scanned.match(/^<!--\s*\/?specflow:references/gm) ?? []).length !== 2) throw new Error('Duplicate Host reference boundary');
  const links: ParsedReferenceLink[] = [];
  const sources = new Set<string>();
  for (const link of section.matchAll(/\[([^\]\n]+)\]\(([^\s)]+)\)/g)) {
    let source: SourceIdentity;
    try { source = parseDocumentSource(link[1], link[2], null); } catch { throw new Error('Invalid Host reference URL'); }
    if (sources.has(source.sourceId)) throw new Error('Invalid or duplicate Host reference URL');
    sources.add(source.sourceId);
    links.push({ title: source.title, url: source.url, source });
  }
  return { body: content.slice(0, starts[0].index!).replace(/\n\n$/, ''), hash: starts[0][1], links };
}
export function appendReferences(content: string, record: SnapshotRecord<AnyReferenceSnapshot> | null, language: 'en' | 'zh-CN'): string {
  if (!record) return content;
  const body = parseReferences(content).body.trimEnd(), { snapshot, hash } = record;
  const references = snapshotReferences(snapshot);
  const supplemented = references.filter(reference => reference.mode === 'supplemented');
  const inherited = references.filter(reference => reference.mode === 'inherited');
  const zh = language === 'zh-CN';
  const lines = [body, '', '<!-- specflow:references:v1 snapshot=' + hash + ' -->', '', '---', '', zh ? '### 引用说明' : '### References', ''];
  const retrieval=references.length ? referenceRetrievalStatus(snapshot,zh) : null;
  if(retrieval)lines.push(retrieval,'');
  const links = (entries: typeof supplemented) => entries.map(entry => '- [' + entry.source.title + '](' + entry.source.url + ')');
  if (supplemented.length) lines.push(zh ? '本阶段补充以下资料，用于核对相关业务语义与技术约束。' : 'The following material was supplied for this stage to check business semantics and technical constraints.', '', ...links(supplemented), '');
  if (inherited.length) {
    const baseline = inherited.some(reference => reference.originStageId === snapshot.authority.stageId);
    const origins = [...new Set(inherited.map(reference => reference.originStageId.toUpperCase()))].join(' / ');
    lines.push(baseline ? (zh ? '本次返工未新增外部资料，沿用上一稿的以下引用。' : 'This revision adds no external material and reuses the previous draft references.') :
      (zh ? (supplemented.length ? '沿用已审核 ' : '本阶段未新增外部资料，沿用已审核 ') + origins + ' 的以下引用。' : (supplemented.length ? 'References inherited from approved ' : 'No external material was added; references are inherited from approved ') + origins + ' content.'), '', ...links(inherited), '');
  }
  if (!supplemented.length && !inherited.length) lines.push(...emptyReferenceStatus(snapshot,zh).flatMap(line=>[line,'']));
  return [...lines, endMarker, ''].join('\n');
}
