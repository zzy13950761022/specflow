export interface SearchConceptInput {
  text: string;
  reason: string;
}

const allowed = /^[A-Za-z0-9 ._+()-]{3,80}$/;
const forbidden = /(?:https?|www\.|[A-Z][A-Z0-9]{1,15}-\d+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:\d{1,3}\.){3}\d{1,3})/i;
const highEntropy = /(?:^|\s)[A-Za-z0-9_-]{24,}(?:$|\s)/;
const normalize = (value: string) => value.normalize('NFKC').replace(/,/g,' ').trim().replace(/\s+/g,' ');

export function sanitizeSearchConcepts(input: SearchConceptInput[], sensitiveLiterals: string[]): SearchConceptInput[] {
  if (input.length > 3) throw new Error('Documentation search concept count exceeds three');
  const sensitive = sensitiveLiterals.map(value => normalize(value).toLowerCase()).filter(value => value.length >= 3);
  const output: SearchConceptInput[] = [];
  for (const item of input) {
    const value = normalize(item.text);
    const folded = value.toLowerCase();
    if (!allowed.test(value) || forbidden.test(value) || highEntropy.test(value) || sensitive.some(secret => folded.includes(secret))) {
      throw new Error('Unsafe documentation search concept');
    }
    if (!output.some(existing => existing.text.toLowerCase() === folded)) {
      output.push({ text: value.toLowerCase(), reason: item.reason });
    }
  }
  return output;
}
