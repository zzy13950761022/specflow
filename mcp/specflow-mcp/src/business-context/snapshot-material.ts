import type { DynamicExcerpt, DynamicReferenceEntry, ReferenceSnapshot, ReferenceSnapshotV3 } from './schemas.js';
import { parseDocumentSource } from './source.js';

export type AnyReferenceSnapshot = ReferenceSnapshot | ReferenceSnapshotV3;
export function snapshotReferences(snapshot: AnyReferenceSnapshot): DynamicReferenceEntry[] {
  if(snapshot.schemaVersion===3)return snapshot.references;
  return snapshot.references.map(reference=>({source:parseDocumentSource(reference.title,reference.url,null),originStageId:reference.originStageId,mode:reference.mode}));
}
export function snapshotExcerpts(snapshot: AnyReferenceSnapshot): DynamicExcerpt[] {
  if(snapshot.schemaVersion===3)return snapshot.excerpts;
  const references=new Map(snapshot.references.map(reference=>[reference.key,parseDocumentSource(reference.title,reference.url,null)]));
  return snapshot.excerpts.flatMap(excerpt=>{
    const source=references.get(excerpt.key); if(!source)return [];
    return [{source,markdown:excerpt.markdown,contentHash:excerpt.contentHash,contentLength:null,verifiedAt:excerpt.verifiedAt}];
  });
}
