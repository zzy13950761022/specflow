import { BusinessContextService } from '../business-context/service.js';
import { BusinessContextSelector } from '../business-context/selector.js';

/** Deterministic no-material context for tests outside document retrieval. */
export function noMaterialBusinessContext(): BusinessContextService {
  const selector = new BusinessContextSelector(async turn => {
    const properties = (turn.schema as { properties?: Record<string, unknown> }).properties ?? {};
    const selection = 'concepts' in properties
      ? { concepts: [], noMaterialReason: 'No relevant material in this fixture' }
      : 'documents' in properties
        ? { documents: [], noMaterialReason: 'No relevant material in this fixture' }
        : { fragments: [], links: [], noMaterialReason: 'No relevant material in this fixture' };
    return { sessionId: 'no-material-fixture', text: JSON.stringify(selection) };
  });
  return new BusinessContextService({
    createRun: () => ({ search: async () => [], fetch: async () => [] }),
  }, selector);
}
