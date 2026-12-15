import type { StageId } from '../core/schemas.js';
import { publicProgressMessage, type AgentProgressEvent, type ProgressActivity } from '../automation/agent-progress.js';

export interface ExecutionProgress {
  runId: string; stageId: StageId; revision: number; phase: 'artifact' | 'plan' | 'implementation' | 'reports';
  startedAt: string; updatedAt: string; lastActivityAt?: string; finishedAt?: string;
  activity: ProgressActivity; supported: boolean; outputChars: number; sequence: number;
  messages: Array<{ at: string; kind: 'agent' | 'activity'; text: string }>;
}

/** One bounded accumulator per run. Persistence is serialized and throttled. */
export class ProgressRecorder {
  private value: ExecutionProgress;
  private timer?: ReturnType<typeof setTimeout>;
  private pending = Promise.resolve();
  private savedSequence = 0;
  private closed = false;
  constructor(authority: Pick<ExecutionProgress, 'runId' | 'stageId' | 'revision' | 'phase'>, supported: boolean, private persist: (progress: ExecutionProgress) => Promise<void>) {
    const now = new Date().toISOString();
    this.value = { ...authority, startedAt: now, updatedAt: now, supported, activity: 'preparing', outputChars: 0, sequence: 0, messages: [] };
  }
  get snapshot(): ExecutionProgress { return structuredClone(this.value); }
  get runId(): string { return this.value.runId; }
  record(event: AgentProgressEvent): void {
    if (this.closed) return;
    const now = new Date().toISOString();
    if (event.type === 'message') {
      const text = publicProgressMessage(event.text);
      if (!text) return;
      if (this.value.messages.at(-1)?.text !== text) this.value.messages = [...this.value.messages, { at: now, kind: 'agent' as const, text }].slice(-5);
    } else if (event.type === 'output') {
      if (!Number.isSafeInteger(event.characters) || event.characters <= 0) return;
      this.value.outputChars = Math.min(Number.MAX_SAFE_INTEGER, this.value.outputChars + event.characters);
      this.value.activity = 'generating';
    } else this.value.activity = event.activity;
    this.value.lastActivityAt = now; this.value.updatedAt = now; this.value.sequence++;
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, 2000);
      this.timer.unref?.();
    }
  }
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.pending = this.pending.then(async () => {
      if (this.value.sequence <= this.savedSequence) return;
      const snapshot = this.snapshot;
      await this.persist(snapshot); this.savedSequence = snapshot.sequence;
    }).catch(() => { /* Telemetry failure never grants authority or fails an Agent turn. Retry on the next update. */ });
    await this.pending;
  }
  async finish(activity: 'completed' | 'failed' | 'stopped'): Promise<void> {
    if (this.closed) return;
    this.value.activity = activity; this.value.finishedAt = new Date().toISOString();
    this.value.updatedAt = this.value.finishedAt; this.value.sequence++;
    this.close(); await this.flush();
  }
  close(): void { this.closed = true; if (this.timer) clearTimeout(this.timer); this.timer = undefined; }
}
