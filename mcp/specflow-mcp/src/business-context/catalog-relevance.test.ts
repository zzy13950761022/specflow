import { expect, it } from 'vitest';
import { prioritizeCatalog } from './catalog-relevance.js';
import { parseDocumentSource, type CatalogEntry } from './source.js';
function entry(title: string, topic: string, rank: number): CatalogEntry {
 return {source:parseDocumentSource(title,'https://docs.example.test/guides/'+topic,'doc-'+topic,['https://docs.example.test'],'fixture','v1') as CatalogEntry['source'],queryIndex:0,rank};
}
it('prioritizes the business object over unrelated authorization and visibility titles',()=>{
 const catalog=[entry('User Authorization in Sample Store','a',1),entry('Product Visibility','b',2),entry('Scoring Your Product Content','c',3),entry('Content Catalog Management','d',4)];
 const result=prioritizeCatalog(catalog,['content catalogs read only permissions','store configuration catalog access']);
 expect(result[0].source.title).toBe('Content Catalog Management');
 expect(result.map(item=>item.source.documentId).sort()).toEqual(catalog.map(item=>item.source.documentId).sort());
 expect(result.find(item=>item.source.documentId==='doc-d')).toBe(catalog[3]);
 expect(result[0].rank).toBe(4);expect(catalog[0].rank).toBe(1);
});
it('keeps semantic matches and original ordering when no business-object terms match',()=>{
 const catalog=[entry('Authentication and Authorization','a',1),entry('Storefront Scope Restrictions','b',2)];
 expect(prioritizeCatalog(catalog,['scope based authorization','action visibility control'])).toEqual(catalog);
 expect(prioritizeCatalog(catalog,['unmatched subject'])).toEqual(catalog);
});
it('preserves ranking ties and does not treat substring overlaps as object matches',()=>{
 const catalog=[entry('Storefront Configuration','a',1),entry('Store Configuration','b',2),entry('Store Management','c',3)];
 expect(prioritizeCatalog(catalog,['store configuration read only access']).map(item=>item.source.title)).toEqual(['Store Configuration','Store Management','Storefront Configuration']);
});
