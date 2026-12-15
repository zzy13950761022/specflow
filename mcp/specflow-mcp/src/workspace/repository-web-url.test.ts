import { expect, it } from 'vitest';
import { repositoryWebUrl } from './repository-url.js';

it.each([
  'https://github.com/team/spec-workspace.git',
  'git@github.com:team/spec-workspace.git',
  'ssh://git@github.com/team/spec-workspace.git',
])('converts %s to a GitHub browser URL', value => {
  expect(repositoryWebUrl(value)).toBe('https://github.com/team/spec-workspace');
});
it.each([
  '/tmp/spec.git', 'file:///tmp/spec.git', 'ssh://git@github.com:2222/team/spec.git',
  'https://user:secret@github.com/team/spec.git',
  'https://github.com/team/spec.git?token=secret',
  'https://github.com/team/spec/blob/main',
  'https://gitlab.com/team/spec.git',
  'https://github.com/team%2Fother/spec.git',
])('does not invent a document browser URL for %s', value => {
  expect(repositoryWebUrl(value)).toBeUndefined();
});
