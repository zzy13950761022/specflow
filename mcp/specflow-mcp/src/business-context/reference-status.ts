import type { AnyReferenceSnapshot } from './snapshot-material.js';
import { policy } from './policy.js';

// Reasons are untrusted selector output, not citations or Host control markers.
const plainReason = (value: string) => value.replace(/\s+/g,' ').replace(/\[/g,'［').replace(/\]/g,'］')
  .replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/\x60/g,'’').slice(0,600);
function reusedPreparation(snapshot: Extract<AnyReferenceSnapshot,{schemaVersion:3}>): boolean {
  const selection=snapshot.selection;
  const legacySpecReuse=selection.preparedRunId === undefined && snapshot.authority.stageId === 'spec' && snapshot.authority.revision>0 &&
    snapshot.inheritance==='local-snapshot' && snapshot.parentSnapshotHashes.length>0;
  return selection.preparedRunId !== undefined ? selection.preparedRunId !== snapshot.authority.runId : legacySpecReuse;
}
export function referenceRetrievalStatus(snapshot: AnyReferenceSnapshot, zh: boolean): string | null {
  if(snapshot.schemaVersion !== 3)return null;
  const selection=snapshot.selection,reused=reusedPreparation(snapshot);
  const prefix=reused?'上一轮':!policy(snapshot.authority.stageId).discover?'本阶段':'';
  return zh ? prefix+'已执行 '+selection.concepts.length+' 次检索，获得 '+selection.catalog.length+' 条候选，读取 '+selection.fetched.length+' 篇原文。' :
    (reused?'The previous run completed ':'This stage completed ')+selection.concepts.length+' searches, returned '+selection.catalog.length+' candidates and read '+selection.fetched.length+' originals.';
}
export function emptyReferenceStatus(snapshot: AnyReferenceSnapshot, zh: boolean): string[] {
  if(snapshot.schemaVersion !== 3) return [zh?'本阶段未新增外部资料。':'No external material was added for this stage.'];
  const selection=snapshot.selection,reused=reusedPreparation(snapshot);
  const lines:string[]=[];
  if(reused)lines.push(zh?'本次沿用上一稿资料快照，未重新检索。':'This revision reuses the previous material snapshot; no new search was performed.');
  if(selection.concepts.length) {
    lines.push(referenceRetrievalStatus(snapshot,zh)!);
    lines.push(zh?'未选出与本阶段相关的可引用资料。':'No relevant material was selected for citation in this stage.');
  } else lines.push(zh ? (policy(snapshot.authority.stageId).discover ? '本阶段未发起外部资料检索，未生成可用检索概念。':'本阶段不执行外部资料检索，未获得可继承的引用。') :
    (policy(snapshot.authority.stageId).discover ? 'No external search was performed; no usable search concepts were generated.':'This stage does not search external sources; no approved references were available to inherit.'));
  if(selection.noMaterialReason)lines.push((zh?'未采用原因（选择结果）：':'Selection reason: ')+plainReason(selection.noMaterialReason));
  return lines;
}
