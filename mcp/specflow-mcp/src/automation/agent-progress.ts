/** Observational events only: never tool arguments, reasoning or structured output. */
export type ProgressActivity = 'preparing' | 'starting' | 'reading' | 'tool' | 'generating' | 'checking' | 'completed' | 'failed' | 'stopped';
export type AgentProgressEvent =
  | { type: 'activity'; activity: ProgressActivity }
  | { type: 'message'; text: string }
  | { type: 'output'; characters: number };

export function publicProgressMessage(text: string): string {
  if (text.trim().startsWith('{') || text.trim().startsWith('[') || /-----BEGIN [^-]*PRIVATE KEY-----/.test(text)) return '';
  const safe = text
    .replace(/Bearer[ ]+[^ ,;]+/gi, 'Bearer [redacted]')
    .replace(/(api[_-]?key|token|secret|password|authorization)(["']?[ ]*[:=][ ]*["']?)[^ ,;"']+/gi, '$1$2[redacted]')
    .replace(/gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]{12,}/g, '[redacted]')
    .replace(/(https?:[/][/])[^/@ ]+:[^/@ ]+@/g, '$1[redacted]@');
  return Array.from(safe).filter(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127 || char.charCodeAt(0) === 10).join('').trim().slice(0, 600);
}
