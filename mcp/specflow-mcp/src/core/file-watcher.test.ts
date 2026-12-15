import { expect, it } from 'vitest';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppCore } from './app-core.js';
import { FileWatcher } from './file-watcher.js';
import type { DomainEvent } from './event-bus.js';
import { ProgressRecorder } from '../workspace/progress.js';
it('ignores translation cache writes while still refreshing real spec metadata changes', async () => {
  const home = await mkdtemp(join(tmpdir(), 'translation-watch-')); const oldHome = process.env.SPECFLOW_HOME; process.env.SPECFLOW_HOME = home;
  const app = new AppCore({ runnerEnabled: false }); const watcher = new FileWatcher(app);
  try {
    const spec = await app.workspace.createSpec({ ticketId: 'WATCH-TRANSLATION', title: 'Original' });
    const target = { specId: spec.specId, scope: 'shared' as const };
    const store = (await app.workspace.centers.findSpec(spec.specId)).store;
    await watcher.start();
    const events: DomainEvent[] = []; const unsubscribe = app.events.subscribe(event => events.push(event));
    try {
      const cache = store.localPath(target, 'translations/zh-CN'); await mkdir(cache, { recursive: true });
      await writeFile(join(cache, 'reading.json'), JSON.stringify({ value: '中文阅读副本' }));
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(events.filter(event => event.type === 'workspace.updated')).toHaveLength(0);
      await store.saveMetadata({ ...spec, title: 'Actual spec edit' });
      await expect.poll(() => events.filter(event => event.type === 'workspace.updated').length).toBeGreaterThan(0);
    } finally { unsubscribe(); }
  } finally { await watcher.stop(); await app.workspace.stop(); if (oldHome === undefined) delete process.env.SPECFLOW_HOME; else process.env.SPECFLOW_HOME = oldHome; await rm(home, { recursive: true, force: true }); }
});
it('forwards external runtime progress without a global refresh, but refreshes terminal transitions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'progress-watch-')); process.env.SPECFLOW_HOME = home;
  const app = new AppCore({ runnerEnabled: false }); const watcher = new FileWatcher(app);
  try {
    const spec = await app.workspace.createSpec({ ticketId: 'WATCH-P', title: 'Progress' });
    const target = { specId: spec.specId, scope: 'shared' as const };
    const store = (await app.workspace.centers.findSpec(spec.specId)).store;
    const recorder = new ProgressRecorder({ runId: 'external-run', stageId: 'spec', revision: 0, phase: 'artifact' }, true, async () => {});
    const runtime = { status: 'running' as const, runId: 'external-run', pid: process.pid + 100000, progress: recorder.snapshot };
    await store.saveRuntime(target, runtime); await watcher.start();
    const events: DomainEvent[] = []; const unsubscribe = app.events.subscribe(event => events.push(event));
    try {
      recorder.record({ type: 'message', text: 'External progress' }); recorder.close();
      await store.saveRuntime(target, { ...runtime, progress: recorder.snapshot });
      await expect.poll(() => events.filter(event => event.type === 'workspace.progress').length, { timeout: 4000 }).toBe(1);
      expect(events.filter(event => event.type === 'workspace.updated')).toHaveLength(0);
      await store.saveRuntime(target, { ...runtime, status: 'failed', error: 'Stopped remotely', progress: recorder.snapshot });
      await expect.poll(() => events.filter(event => event.type === 'workspace.updated').length, { timeout: 4000 }).toBeGreaterThan(0);
    } finally { unsubscribe(); }
  } finally { await watcher.stop(); await app.workspace.stop(); delete process.env.SPECFLOW_HOME; await rm(home, { recursive: true, force: true }); }
});
it('watches external scoped metadata edits and emits workspace refreshes without starting Agents', async () => {
  const home = await mkdtemp(join(tmpdir(), 'scoped-watch-')); process.env.SPECFLOW_HOME = home;
  const app = new AppCore({ runnerEnabled: false }); const watcher = new FileWatcher(app);
  try {
    const spec = await app.workspace.createSpec({ ticketId: 'WATCH-1', title: 'Before' }); await watcher.start();
    const changed = new Promise<void>((resolve, reject) => { const timer = setTimeout(() => { unsubscribe(); reject(new Error('No scoped workspace event')); }, 3000); const unsubscribe = app.events.subscribe(event => { if (event.type === 'workspace.updated') { clearTimeout(timer); unsubscribe(); resolve(); } }); });
    const item = await app.workspace.centers.findSpec(spec.specId); await item.store.saveMetadata({ ...spec, title: 'External edit' }); await changed;
    const view = await app.workspace.getFlow({ specId: spec.specId, scope: 'shared' }); expect(view.metadata.title).toBe('External edit'); expect(view.execution.status).toBe('ready');
  } finally { await watcher.stop(); await app.workspace.stop(); delete process.env.SPECFLOW_HOME; await rm(home, { recursive: true, force: true }); }
});
