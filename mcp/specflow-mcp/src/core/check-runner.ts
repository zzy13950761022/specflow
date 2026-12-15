import { promises as fs } from 'fs';
import { dirname, join, relative, resolve, sep } from 'path';
import { createHash, randomUUID } from 'crypto';
import { spawn } from 'child_process';
import { z } from 'zod';
import type { CheckEvidence } from './schemas.js';
import { processGroupAlive } from './processes.js';

const CommandSchema = z.object({
  command: z.string().min(1), args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().min(1).max(600_000).default(120_000), coverageReport: z.string().optional(),
});
const GeneratedPathSchema = z.string().min(1).refine((path) =>
  path === path.trim() && !/[\\:*?\[\]\r\n\0]/.test(path) &&
  path.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
  'generatedPaths must contain exact repository-relative file or directory paths without traversal or globs.'
);
const ConfigSchema = z.object({
  test: CommandSchema.optional(), build: CommandSchema.optional(),
  generatedPaths: z.array(GeneratedPathSchema).default([]),
});
const IGNORED_NAMES = new Set(['.git', '.specflow', 'node_modules']);
const GENERATED_PATHS = new Set(['dist', 'build', 'coverage', 'test-results', 'playwright-report', '.playwright-mcp', 'dashboard_frontend/dist']);
// Do not launch repository commands until their process-group owner is durable.
// If the controller dies before authorization, stdin closes and the wrapper exits.
const CHECK_BOOTSTRAP = `
const {spawn} = require('child_process');
let started = false;
process.stdin.once('data', () => {
  started = true;
  const child = spawn(process.argv[1], process.argv.slice(2), {stdio: ['ignore', 'inherit', 'inherit']});
  child.on('error', error => {console.error(error.message); process.exitCode = 1;});
  child.on('close', code => process.exit(code ?? 1));
});
process.stdin.on('end', () => {if (!started) process.exit(1);});
`;

async function writeCheckOwner(lock: string, owner: { pid: number; runId: string; childPid?: number }) {
  const temporary = join(lock, randomUUID() + '.tmp');
  try {
    await fs.writeFile(temporary, JSON.stringify(owner));
    await fs.rename(temporary, join(lock, 'owner.json'));
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function fingerprint(repoPath: string, configurationRepo = repoPath): Promise<string> {
  const rawConfig = await fs.readFile(join(configurationRepo, '.specflow', 'checks.json'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return '{}';
  });
  const config = ConfigSchema.parse(JSON.parse(rawConfig));
  const generatedPaths = [...new Set(config.generatedPaths)].sort();
  const hash = createHash('sha256');
  // Bind evidence to the exclusion policy, including checks at approval/advance.
  // Version this change so earlier evidence cannot use a different file scope.
  hash.update('fingerprint-v3\0');
  hash.update(JSON.stringify({ test: config.test, build: config.build }));
  hash.update(JSON.stringify(generatedPaths));
  hash.update('\0');
  async function walk(dir: string) {
    for (const entry of (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      const rel = relative(repoPath, path).split(sep).join('/');
      if (IGNORED_NAMES.has(entry.name) || GENERATED_PATHS.has(rel) ||
          generatedPaths.some((output) => rel === output || rel.startsWith(output + '/'))) continue;
      if (entry.isSymbolicLink()) { hash.update(relative(repoPath, path)); hash.update(await fs.readlink(path)); }
      else if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) { hash.update(relative(repoPath, path)); hash.update(Buffer.from([0])); hash.update(await fs.readFile(path)); hash.update(Buffer.from([0])); }
    }
  }
  await walk(repoPath);
  return hash.digest('hex');
}

async function coveragePath(repo: string, report: string): Promise<string> {
  const root = await fs.realpath(repo);
  const path = resolve(root, report);
  const rel = relative(root, path);
  if (!rel.startsWith('coverage' + sep) || !path.endsWith('.json')) throw new Error('coverageReport must be a JSON file inside coverage/.');
  let cursor = root;
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part);
    const stat = await fs.lstat(cursor).catch(() => null);
    if (stat?.isSymbolicLink()) throw new Error('coverageReport must not traverse symlinks.');
  }
  return path;
}

export interface CheckDestination { outputDirectory: string; lockDirectory?: string; signal?: AbortSignal; onPid?: (pid: number) => Promise<void> }
export async function runCheck(repo: string, ticketId: string, stageId: 'test' | 'build', runId: string = randomUUID(), configurationRepo = repo, destination?: CheckDestination): Promise<CheckEvidence> {
  const root = await fs.realpath(repo);
  const lock = destination?.lockDirectory ?? join(root, '.specflow', 'repository-check.lock');
  await fs.mkdir(dirname(lock), { recursive: true });
  try { await fs.mkdir(lock); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('A repository check is already running. Retry after it completes or recover interrupted execution.');
    throw error;
  }
  try {
    await writeCheckOwner(lock, { pid: process.pid, runId });
    return await executeCheck(root, ticketId, stageId, runId, lock, configurationRepo, destination);
  } finally {
    const owner = await fs.readFile(join(lock, 'owner.json'), 'utf8').then(text => JSON.parse(text) as { childPid?: number }, () => null);
    // Failed termination must retain ownership; explicit recovery also checks the group.
    if (!processGroupAlive(owner?.childPid)) await fs.rm(lock, { recursive: true, force: true });
  }
}

/** Explicit recovery never releases a lock while its owner or command is alive. */
export async function recoverRepositoryCheck(repo: string): Promise<void> {
  const lock = join(await fs.realpath(repo), '.specflow', 'repository-check.lock');
  const recovery = lock + '.recovery';
  if (!await lockMayBeRecovered(lock)) return;
  if (await lockMayBeRecovered(recovery)) await fs.rm(recovery, { recursive: true, force: true });
  try { await fs.mkdir(recovery); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' || (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    await fs.writeFile(join(recovery, 'owner.json'), JSON.stringify({ pid: process.pid }));
    if (await lockMayBeRecovered(lock)) await fs.rm(lock, { recursive: true, force: true });
  } finally { await fs.rm(recovery, { recursive: true, force: true }); }
}

async function lockMayBeRecovered(lock: string): Promise<boolean> {
  try {
    const owner = z.object({ pid: z.number().int().positive(), childPid: z.number().int().positive().optional() }).parse(JSON.parse(await fs.readFile(join(lock, 'owner.json'), 'utf8')));
    if (processGroupAlive(owner.childPid)) return false;
    for (const pid of [owner.pid, owner.childPid].filter((pid): pid is number => pid !== undefined)) {
      try { process.kill(pid, 0); return false; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false; }
    }
    return true;
  } catch (error) {
    if (!(error instanceof SyntaxError) && !(error instanceof z.ZodError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const stat = await fs.stat(lock).catch(() => null);
    return !!stat && Date.now() - stat.mtimeMs > 30_000;
  }
}

async function executeCheck(repo: string, ticketId: string, stageId: 'test' | 'build', runId: string, lock: string, configurationRepo: string, destination?: CheckDestination): Promise<CheckEvidence> {
  destination?.signal?.throwIfAborted();
  const config = ConfigSchema.parse(JSON.parse(await fs.readFile(join(configurationRepo, '.specflow', 'checks.json'), 'utf8')));
  const command = config[stageId];
  if (!command) throw new Error('Configure ' + stageId + ' in .specflow/checks.json before running checks.');
  const report = stageId === 'test' && command.coverageReport ? await coveragePath(repo, command.coverageReport) : undefined;
  if (report) await fs.rm(report, { force: true });
  const before = await fingerprint(repo, configurationRepo);
  const startedAt = new Date().toISOString();
  let output = ''; let bytes = 0; let outputTruncated = false; let timedOut = false;
  const exitCode = await new Promise<number | null>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, ['-e', CHECK_BOOTSTRAP, '--', command.command, ...command.args], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    let termination: Promise<void> | undefined;
    function kill(signal: NodeJS.Signals) {
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* already exited */ }
    }
    const interrupt = () => {
      timedOut = true;
      if (termination) return;
      kill('SIGTERM');
      // The wrapper can close before a descendant with ignored stdio exits.
      // Keep escalation and the repository lock alive until the whole group is gone.
      termination = new Promise<void>(resolve => setTimeout(() => { kill('SIGKILL'); resolve(); }, 100));
    };
    const timer = setTimeout(interrupt, command.timeoutMs);
    destination?.signal?.addEventListener('abort', interrupt, { once: true });
    const collect = (chunk: Buffer) => {
      const room = Math.max(0, 1_048_576 - bytes);
      output += chunk.subarray(0, room).toString('utf8'); bytes += chunk.length;
      if (bytes > 1_048_576) outputTruncated = true;
    };
    child.stdout?.on('data', collect); child.stderr?.on('data', collect);
    child.on('error', (err) => { output += String.fromCharCode(10) + err.message; });
    child.stdin.on('error', () => { /* process exited before authorization */ });
    child.on('close', (code) => {
      destination?.signal?.removeEventListener('abort', interrupt); clearTimeout(timer);
      void (async () => {
        if (termination) {
          await termination;
          const deadline = Date.now() + 2_000;
          while (processGroupAlive(child.pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
          if (processGroupAlive(child.pid)) throw new Error('Check process group did not terminate; repository lock retained.');
        }
        resolveRun(code);
      })().catch(rejectRun);
    });
    if (child.pid) void writeCheckOwner(lock, { pid: process.pid, childPid: child.pid, runId }).then(async () => {
      if (child.pid) await destination?.onPid?.(child.pid);
      if (destination?.signal?.aborted) interrupt();
      else child.stdin.end('run');
    }).catch((error) => { output += String.fromCharCode(10) + String(error); kill('SIGKILL'); });
  });
  let coverage: number | undefined;
  if (report) {
    try {
      const data = JSON.parse(await fs.readFile(report, 'utf8'));
      const lines = z.object({ pct: z.number().min(0).max(100), total: z.number().positive(), covered: z.number().nonnegative() }).parse(data.total?.lines);
      if (lines.covered <= lines.total) coverage = Math.min(lines.pct / 100, lines.covered / lines.total);
    } catch { /* Missing/invalid report remains insufficient evidence. */ }
  }
  const codeChanged = before !== await fingerprint(repo, configurationRepo);
  const outputDirectory = destination ? resolve(destination.outputDirectory) : join(repo, '.specflow', 'evidence', ticketId);
  const outputPath = destination ? join(outputDirectory, runId + '.log') : join('.specflow', 'evidence', ticketId, runId + '.log');
  await fs.mkdir(outputDirectory, { recursive: true });
  await fs.writeFile(join(outputDirectory, runId + '.log'), output, 'utf8');
  const evidence: CheckEvidence = {
    runId, stageId, command: command.command, args: command.args, exitCode,
    startedAt, finishedAt: new Date().toISOString(), codeFingerprint: before,
    codeChanged, timedOut, outputTruncated, outputPath, coverage,
  };
  await fs.writeFile(join(outputDirectory, runId + '.json'), JSON.stringify(evidence, null, 2));
  return evidence;
}

export function assertEvidence(evidence: CheckEvidence | undefined, stageId: 'test' | 'build', currentFingerprint?: string): void {
  if (!evidence || evidence.stageId !== stageId || evidence.exitCode !== 0 || evidence.timedOut || evidence.codeChanged || evidence.outputTruncated) {
    throw new Error('Run a successful platform ' + stageId + ' check before approving or advancing.');
  }
  if (currentFingerprint !== undefined && currentFingerprint !== evidence.codeFingerprint) throw new Error('Code changed since verification. Run the check again.');
  if (stageId === 'test' && (evidence.coverage === undefined || evidence.coverage < 0.8)) throw new Error('Actual line coverage >= 80% is required; configure a fresh coverage report.');
}
