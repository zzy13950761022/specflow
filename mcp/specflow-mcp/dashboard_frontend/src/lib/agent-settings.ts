import type { AgentSettings } from '../types';
export function newestAgentSettings(current: AgentSettings | null, incoming: AgentSettings): AgentSettings {
  return current && current.revision > incoming.revision ? current : incoming;
}
