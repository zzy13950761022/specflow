import { expect, it } from 'vitest';
import { parseJiraStatus, parseJiraTransitions, selectMilestoneDestination, statusRank } from './jira-status.js';

const result = (data: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
it('parses keyed JSON and the formatted Jira issue status line without trusting description status text', () => {
  expect(parseJiraStatus(result({ key: 'TEST-1', fields: { status: { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } } } }), 'TEST-1')).toEqual({ id: '3', name: 'In Progress', category: 'indeterminate' });
  expect(parseJiraStatus({ content: [{ type: 'text', text: 'TEST-1: Feature\n- Type: Story\n- Status: Open\n- Created: today\n- Description: x\n- Status: Done' }] }, 'TEST-1')).toEqual({ name: 'Open' });
  expect(() => parseJiraStatus(result({ key: 'OTHER-1', fields: { status: { name: 'Done' } } }), 'TEST-1')).toThrow(/different ticket/i);
});
it('selects destinations instead of transition labels and blocks ambiguous or field-requiring transitions', () => {
  const transitions = parseJiraTransitions(result({ transitions: [
    { id: '41', name: 'Submit', to: { name: 'In Review' } },
    { id: '81', name: 'Resolve', to: { name: 'Resolved' }, fields: { resolution: { required: true } } },
  ] }));
  expect(selectMilestoneDestination('review', transitions)).toMatchObject({ id: '41', name: 'In Review' });
  expect(() => selectMilestoneDestination('done', transitions)).toThrow(/required fields/i);
  expect(() => selectMilestoneDestination('review', [...transitions, { id: '42', name: 'In Review', requiresFields: false }])).toThrow(/ambiguous/i);
  expect(() => selectMilestoneDestination('progress', transitions)).toThrow(/mapping/i);
});
it('uses explicit workflow mappings and recognizes advanced states without treating Ready for Development as implementation', () => {
  const transitions = [{ id: '7', name: 'Quality gate', requiresFields: false }];
  expect(selectMilestoneDestination('review', transitions, { review: 'Quality gate' }).id).toBe('7');
  expect(statusRank({ name: 'Quality gate' }, { review: 'Quality gate' })).toBe(2);
  expect(statusRank({ name: 'Ready for Development' })).toBe(0);
  expect(statusRank({ name: 'In Acceptance' })).toBe(2);
  expect(statusRank({ name: 'Closed', category: 'done' })).toBe(3);
  expect(statusRank({ name: 'Custom unknown' })).toBeUndefined();
});
