import { useEffect, useState } from 'react';
import { api } from '../api';
import type { AgentProfile } from '../types';

function sourceKey(profile: AgentProfile) {
  return JSON.stringify({ agent: profile.agent, command: profile.command || undefined, configPath: profile.configPath || undefined });
}

/** Resolve display values without pinning configurations that follow the local model. */
export function useAgentModels(profiles: AgentProfile[], refresh: number) {
  const [localModels, setLocalModels] = useState<Record<string, string>>({});
  const sources = JSON.stringify([...new Set(profiles.filter((profile) => !profile.model).map(sourceKey))].sort());

  useEffect(() => {
    let alive = true;
    const keys: string[] = JSON.parse(sources);
    keys.forEach((key) => {
      const update = (model: string) => { if (alive) setLocalModels((current) => ({ ...current, [key]: model })); };
      void api.detectAgent(JSON.parse(key)).then((detected) => {
        update(detected.available && !detected.error ? detected.model || 'Agent default' : 'Model unavailable');
      }).catch(() => update('Model unavailable'));
    });
    return () => { alive = false; };
  }, [sources, refresh]);

  return (profile: AgentProfile) => profile.model || localModels[sourceKey(profile)] || 'Reading local model…';
}
