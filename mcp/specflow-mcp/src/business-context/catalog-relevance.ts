import type { CatalogEntry } from './source.js';

const singular = (word: string) => word.length > 4 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0,-1) : word;
const words = (value: string) => (value.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(singular);
const generic = new Set(words('the and or for with to in on of a an read only access permission authorization authentication management configuration test testing user interface action visibility control scope based'));
/** Title matches guide selection without deleting semantic hits or changing provider ranks/identities. */
export function prioritizeCatalog(catalog: CatalogEntry[], concepts: string[]): CatalogEntry[] {
  const topics = concepts.map(concept => [...new Set(words(concept).filter(word => word.length > 2 && !generic.has(word)))]);
  const score = (entry: CatalogEntry) => {
    const titleWords = words(entry.source.title), title = ' ' + titleWords.join(' ') + ' ', tokens = new Set(titleWords);
    return Math.max(0,...topics.map(topic => {
      let value = topic.filter(word => tokens.has(word)).length * 4;
      for(let index=1;index<topic.length;index++) if(title.includes(' '+topic[index-1]+' '+topic[index]+' ')) value += 4;
      return value;
    }));
  };
  return catalog.map((entry,index)=>({entry,index,score:score(entry)})).sort((a,b)=>b.score-a.score||a.index-b.index).map(item=>item.entry);
}
