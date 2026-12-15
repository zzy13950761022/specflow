import chokidar, { type FSWatcher } from 'chokidar';
import { join, basename } from 'path';
import type { AppCore } from './app-core.js';
import type { RepoEntry } from './repo-registry.js';
import { logger } from './logger.js';
import { realpath } from 'node:fs/promises';
import { readJson } from '../workspace/io.js';
import type { AgentRuntime, FlowTarget } from '../workspace/models.js';

/**
 * Watches each registered repo's .specflow/specs directory for external edits
 * (e.g. the MCP process — "Claude" — writing a spec while the dashboard runs in
 * a different process). On change it re-reads the spec and re-emits a
 * spec.updated event so the dashboard board self-heals (Invariant #2).
 *
 * Without this, mutations made by a different process than the one hosting the
 * dashboard's EventBus would never reach the browser.
 */
export class FileWatcher {
  private watchers = new Map<string, FSWatcher>();
  private workspaceWatcher?: FSWatcher;
  private unsubscribe?: () => void;
  private runtimeVersions = new Map<string, { state: string; sequence?: number }>();
  private workspaceChanges = Promise.resolve();

  constructor(private readonly app: AppCore) {}

  async start(): Promise<void> {
    const repos = await this.app.listRepos();
    for (const repo of repos) this.watchRepo(repo);

    // Pick up repos added after start.
    this.unsubscribe = this.app.events.subscribe((event) => {
      if (event.type === 'repo.added') {
        this.app.registry.resolve(event.repoId).then((entry) => {
          if (entry) this.watchRepo(entry);
        });
      }
      if (event.type === 'repo.removed') this.unwatch(event.repoId);
    });
    const home = await realpath(this.app.workspace.config.home);
    this.workspaceWatcher = chokidar.watch(join(home, 'cache', 'spec'), {
      ignoreInitial: true, usePolling: true, interval: 120,
      ignored: /(^|[/\\])(?:\.git|agent-runtime|check-output)(?:[/\\]|$)|(^|[/\\])localData[/\\]translations(?:[/\\]|$)/,
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
    });
    const refresh = (path: string) => {
      this.workspaceChanges = this.workspaceChanges.then(() => this.workspaceChanged(path)).catch(() => this.app.workspace.notify());
    };
    this.workspaceWatcher.on('add', refresh).on('change', refresh).on('unlink', refresh).on('unlinkDir', refresh);
    await new Promise<void>((resolve, reject) => this.workspaceWatcher!.once('ready', resolve).once('error', reject));
    // Establish a baseline for already-running executions in another process.
    for (const [directory, files] of Object.entries(this.workspaceWatcher.getWatched())) {
      if (files.includes('runtime.local.json')) await this.workspaceChanged(join(directory, 'runtime.local.json'), true);
    }
    this.workspaceWatcher.add([join(home, 'remotes.json'), join(home, 'registry.json')]);
  }

  private async workspaceChanged(path: string, initial = false): Promise<void> {
    // Atomic-write staging files are never independent state mutations.
    if (path.endsWith('.tmp')) return;
    if (basename(path) !== 'runtime.local.json') { if (!initial) this.app.workspace.notify(); return; }
    const runtime = await readJson<AgentRuntime | null>(path, null);
    if (!runtime) { this.runtimeVersions.delete(path); if (!initial) this.app.workspace.notify(); return; }
    const { progress, ...state } = runtime;
    const version = { state: JSON.stringify(state), sequence: progress?.sequence };
    const previous = this.runtimeVersions.get(path); this.runtimeVersions.set(path, version);
    if (initial) return;
    const parts = path.replaceAll(String.fromCharCode(92), '/').split('/');
    const index = parts.lastIndexOf('specs');
    const scope = parts[index + 2];
    const target: FlowTarget | undefined = index < 0 ? undefined : scope === 'shared'
      ? { specId: parts[index + 1], scope: 'shared' }
      : scope === 'e2e' ? { specId: parts[index + 1], scope: 'e2e' }
      : scope === 'dev' ? { specId: parts[index + 1], scope: 'dev', repoId: parts[index + 3] } : undefined;
    if (!target || !previous || previous.state !== version.state) { this.app.workspace.notify(target); return; }
    if (runtime.status === 'running' && progress && progress.runId === runtime.runId && progress.sequence !== previous.sequence) {
      this.app.events.emit({ type: 'workspace.progress', target, progress });
    }
  }

  private watchRepo(repo: RepoEntry): void {
    if (this.watchers.has(repo.id)) return;
    // Watch the repo root (always exists) for the nested spec json files.
    // The .specflow/specs dir is created lazily on the first spec write, so
    // watching the leaf directly would miss it. depth 3 reaches
    // <repo>/.specflow/specs/*.json. Polling makes cross-process writes
    // reliable on macOS.
    const watcher = chokidar.watch(join(repo.path, '.specflow'), {
      ignoreInitial: true,
      usePolling: true,
      interval: 120,
      depth: 2,
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
    });

    const onChange = (path: string) => {
      if (!path.endsWith('.json')) return;
      if (!path.includes(join('.specflow', 'specs'))) return;
      const ticketId = path.split('/').pop()!.replace(/\.json$/, '');
      this.reemit(repo.id, ticketId);
    };

    watcher.on('add', onChange).on('change', onChange);
    this.watchers.set(repo.id, watcher);
  }

  private async reemit(repoId: string, ticketId: string): Promise<void> {
    try {
      const spec = await this.app.getSpec(repoId, ticketId);
      if (spec) this.app.events.emit({ type: 'spec.updated', repoId, spec });
    } catch (err) {
      logger.warn('FileWatcher re-emit failed', repoId, ticketId, String(err));
    }
  }

  private async unwatch(repoId: string): Promise<void> {
    const watcher = this.watchers.get(repoId);
    if (watcher) {
      await watcher.close();
      this.watchers.delete(repoId);
    }
  }

  async stop(): Promise<void> {
    this.unsubscribe?.(); this.unsubscribe = undefined;
    await this.workspaceWatcher?.close(); this.workspaceWatcher = undefined;
    await this.workspaceChanges; this.runtimeVersions.clear();
    for (const watcher of this.watchers.values()) await watcher.close();
    this.watchers.clear();
  }
}
