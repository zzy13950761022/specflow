import { z } from 'zod';
import { runAgentTurn } from '../automation/agent-adapters.js';
import { detectAgent } from '../automation/agent-detection.js';
import { sourceOutputSchema } from '../automation/source-changes.js';
import { SubtaskInputSchema, SpecFileSchema } from '../core/schemas.js';
import type { AgentProfile } from '../core/agent-profile.js';
import type { WorkspaceExecutor, WorkspaceTurn, WorkspaceResult } from './application.js';
import { normalizeCommentResults } from './revision-comments.js';
const artifactResult = z.object({ content: z.string().trim().min(1), acceptanceCriteria: SpecFileSchema.shape.acceptanceCriteria.optional(), subtasks: z.array(SubtaskInputSchema).optional(), logsSanitized: z.boolean().optional(), checklistItems: z.array(z.object({ description: z.string(), checked: z.boolean() })).optional(), commentResults: z.unknown().transform(value => normalizeCommentResults(value)).optional() });
// Strict output schemas require every property; optional values use null.
const object = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const array = (properties: Record<string, object>) => ({ type: 'array', items: object(properties) });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const strings = { type: 'array', items: { type: 'string' } }; const str = { type: 'string' };
const criterionString = { type: 'string', minLength: 1 };
const artifactSchema = object({
  content: str,
  commentResults: nullable(array({ commentId: str, result: str })),
  acceptanceCriteria: nullable(array({
    id: criterionString,
    given: { ...criterionString, description: 'The precondition or initial context.' },
    when: { ...criterionString, description: 'The triggering action or event, separate from the expected result.' },
    then: { ...criterionString, description: 'The observable expected result after the triggering action. Must be populated separately.' },
  })),
  subtasks: nullable(array({ id: str, title: nullable(str), description: str, requirementRef: str, files: strings, dependsOn: strings, testRefs: strings })),
  logsSanitized: nullable({ type: 'boolean' }),
  checklistItems: nullable(array({ description: str, checked: { type: 'boolean' } })),
});
function omitNullFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(omitNullFields);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null).map(([key, item]) => [key, omitNullFields(item)]));
  return value;
}
/** Real configured native Agents return data; the application applies writes. */
export class NativeWorkspaceExecutor implements WorkspaceExecutor {
  async available(profile: AgentProfile) { const detection = await detectAgent(profile); return detection.available && !detection.error; }
  async execute(turn: WorkspaceTurn): Promise<WorkspaceResult> { const implementation = turn.phase === 'implementation'; const result = await runAgentTurn({ profile: turn.profile, cwd: turn.cwd, runtime: turn.runtime, prompt: turn.prompt + '\n\n' + (implementation ? 'Read source and return complete UTF-8 source changes in files. The host validates and applies changes. Do not write source yourself.' : 'Read code only and return structured artifact. Use null for optional fields that do not apply to this stage; do not invent unrelated tasks or contracts. REQUIREMENTS must return the full requirements, acceptance criteria, impact analysis and interface/BO contracts as Markdown in content. Do not return a separate JSON requirements document, even if a template requests one. DEVELOP must include subtasks. For each acceptanceCriteria item, populate nonempty id/given/when/then fields separately: given = precondition; when = triggering action; then = observable expected result. Keep the expected result in then even when it also appears in the artifact text. Acceptance criterion IDs: ' + JSON.stringify(turn.acceptanceCriteria.map(c => c.id))), schema: implementation ? sourceOutputSchema : artifactSchema, signal: turn.signal, writable: false, sessionId: turn.sessionId, onPid: turn.onPid, onSession: turn.onSession, onProgress: turn.onProgress }); return implementation ? z.object({ summary: z.string().trim().min(1), files: z.array(z.object({ path: z.string(), content: z.string().nullable() })).min(1) }).parse(JSON.parse(result.text)) : artifactResult.parse(omitNullFields(JSON.parse(result.text))); }
}
