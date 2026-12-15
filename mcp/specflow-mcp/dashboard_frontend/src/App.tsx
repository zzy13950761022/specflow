import { useCallback, useEffect, useRef, useState } from 'react';
import { Outlet, useMatch } from 'react-router-dom';
import { api, connectWs } from './api';
import { Header } from './components/Header';
import { AppContext } from './context/AppContext';
import type { RepoEntry, SpecFile } from './types';
import { useRefreshQueue } from './lib/use-refresh-queue';

export function App() {
  const isDetail = !!useMatch('/repos/:repoId/specs/:ticketId');
  const [repos, setRepos] = useState<RepoEntry[]>([]);
  const [activeRepo, setActiveRepo] = useState<string | null>(null);
  const [specs, setSpecs] = useState<SpecFile[]>([]);
  const [error, setError] = useState<string | null>(null);

  const activeRepoRef = useRef(activeRepo); activeRepoRef.current = activeRepo;
  const { schedule, flush } = useRefreshQueue<string>(async (keys, signal) => {
    try {
      const requests = [...keys].map(async key => {
        if (key === 'repos') {
          const list = await api.listRepos(signal);
          if (signal.aborted) return;
          setRepos(list); setActiveRepo(current => current ?? list[0]?.id ?? null);
        } else {
          const repoId = key.slice('specs:'.length);
          if (repoId !== activeRepoRef.current) return;
          const list = await api.listSpecs(repoId, signal);
          if (!signal.aborted && repoId === activeRepoRef.current) setSpecs(list);
        }
      });
      await Promise.all(requests).catch(async error => { await Promise.allSettled(requests); throw error; });
    } catch (e) { if (!signal.aborted) setError(String((e as Error).message)); }
  });
  const refreshSpecs = useCallback((repoId: string) => flush('specs:' + repoId), [flush]);
  useEffect(() => { void flush('repos'); }, [flush]);
  useEffect(() => {
    setSpecs([]);
    if (activeRepo) void refreshSpecs(activeRepo);
  }, [activeRepo, refreshSpecs]);

  // Keep one subscription across repository switches and ignore unrelated events.
  useEffect(() => connectWs(event => {
    if (event.type?.startsWith('repo.')) schedule('repos');
    if (event.type?.startsWith('spec.') && activeRepoRef.current === event.repoId) schedule('specs:' + event.repoId);
  }, () => {
    schedule('repos');
    if (activeRepoRef.current) schedule('specs:' + activeRepoRef.current);
  }), [schedule]);

  return (
    <AppContext.Provider
      value={{ repos, activeRepo, specs, error, setActiveRepo, refreshSpecs, setError }}
    >
      <div className="h-screen w-screen flex flex-col overflow-hidden">
        <Header
          compact={isDetail}
          repos={repos}
          activeRepo={activeRepo}
          onSelect={setActiveRepo}
          onAdd={async (path) => {
            try {
              const r = await api.addRepo(path);
              setActiveRepo(r.id);
            } catch (e) {
              setError(String((e as Error).message));
            }
          }}
          onBrowse={async () => {
            try {
              const r = await api.pickRepo();
              if (r) setActiveRepo(r.id);
            } catch (e) {
              setError(String((e as Error).message));
            }
          }}
        />
        <main className={isDetail ? "flex-1 min-h-0 flex flex-col gap-2 p-3 overflow-hidden" : "flex-1 flex flex-col gap-4 p-4 overflow-auto"}>
          {error && (
            <div className="glass rounded-xl px-4 py-2 text-sm text-red-600 border-red-400/40">
              {error}
              <button
                className="ml-3 opacity-70 hover:opacity-100"
                onClick={() => setError(null)}
              >
                dismiss
              </button>
            </div>
          )}
          <Outlet />
        </main>
      </div>
    </AppContext.Provider>
  );
}
