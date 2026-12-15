import { afterEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkspaceConfig } from './config.js';
import { SpecCenterService } from './centers.js';

const homes: string[] = [];
afterEach(async () => { await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true }))); });
it('rejects ambiguous identities including hidden Workspaces instead of selecting a different spec', async () => {
  const home = await mkdtemp(join(tmpdir(), 'sf-identity-')); homes.push(home);
  const config = new WorkspaceConfig(home), centers = new SpecCenterService(config);
  await centers.initializeLocal();
  for (const remoteId of ['one', 'two']) {
    await config.addCenter({ remoteId, name: remoteId, url: 'https://example.com/' + remoteId, branch: 'main', rootDir: '/' });
    const store = await centers.getStore(remoteId); await store.initialize();
    await store.createSpec({ ticketId: 'SAME-1', specId: 'same-spec', title: remoteId });
  }
  await config.setShowSpecs('two', false);
  await expect(centers.findSpec('same-spec')).rejects.toThrow(/multiple Workspaces/);
  await centers.removeCenter('two');
  expect((await centers.findSpec('same-spec')).remoteId).toBe('one');
  const local = await centers.getStore('local'); await local.createSpec({ ticketId: 'SAME-1', specId: 'same-spec', title: 'local' });
  await expect(centers.findSpec('same-spec')).rejects.toThrow(/multiple Workspaces/);
});
