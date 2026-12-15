import { describe, expect, it } from 'vitest';
import { validateTemplateDraft } from './PromptTemplateEditor';
describe('template draft validation', () => {
  it('counts UTF-8 bytes rather than JavaScript characters', () => {
    expect(validateTemplateDraft('界'.repeat(43690))).toBe('');
    expect(validateTemplateDraft('界'.repeat(43691))).toContain('128 KiB');
  });
  it('accepts all supported placeholders and escaped literals', () => {
    expect(validateTemplateDraft('{{ticketId}} {{title}} {{upstreamArtifact}} {{testCommand}} {{buildCommand}} {{testFramework}} \\{{literal}}')).toBe('');
    expect(validateTemplateDraft('Ordinary {Markdown} braces')).toBe('');
    expect(validateTemplateDraft('{{unsupported}}')).toContain('unsupported');
  });
});
