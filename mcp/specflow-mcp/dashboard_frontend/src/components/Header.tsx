import { FolderIcon } from './icons';
import { useState } from 'react';
import { SelectDropdown } from './SelectDropdown';
import { AgentSettingsDialog } from './AgentSettingsDialog';
import type { RepoEntry } from '../types';

export function Header({
  compact = false,
  repos,
  activeRepo,
  onSelect,
  onAdd,
  onBrowse,
}: {
  compact?: boolean;
  repos: RepoEntry[];
  activeRepo: string | null;
  onSelect: (id: string) => void;
  onAdd: (path: string) => void;
  onBrowse: () => Promise<void>;
}) {
  const [showSettings, setShowSettings] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [path, setPath] = useState('');
  const [browsing, setBrowsing] = useState(false);
  const active = repos.find((r) => r.id === activeRepo);

  return (
    <header className={compact ? "glass mx-3 mt-2 rounded-xl px-3 py-2 flex items-center gap-3 shrink-0" : "glass m-4 mb-0 rounded-2xl px-6 py-3 flex items-center gap-4 shrink-0"}>
      <div className="w-8 h-8 rounded-xl joule-gradient joule-glow shrink-0" />
      <div className="shrink-0">
        <h1 className="text-base font-semibold tracking-tight leading-tight">Specflow</h1>
      </div>

      <div className="w-px h-8 bg-white/10 mx-1 shrink-0" />

      <div className="flex items-center gap-2 flex-1 min-w-0">
        <span className="text-[11px] text-slate-500 uppercase tracking-widest shrink-0">
          Repo
        </span>

        {repos.length > 0 ? (
          <RepoDropdown repos={repos} activeRepo={activeRepo} onSelect={onSelect} />
        ) : (
          <span className="text-sm text-slate-500 italic">No repos yet</span>
        )}

        {active && (
          <span
            className="text-[11px] text-slate-500 truncate opacity-60 hidden sm:block"
            title={active.path}
          >
            {active.path}
          </span>
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {showAdd ? (
          <div className="flex items-center gap-2">
            <input
              autoFocus
              value={path}
              onChange={(e) => setPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && path.trim()) {
                  onAdd(path.trim());
                  setPath('');
                  setShowAdd(false);
                }
                if (e.key === 'Escape') {
                  setPath('');
                  setShowAdd(false);
                }
              }}
              placeholder="/path/to/repo"
              className="bg-gray-100 rounded-lg px-3 py-1.5 text-sm outline-none border border-blue-200 focus:border-blue-500 w-52"
            />
            <button
              onClick={() => {
                if (path.trim()) {
                  onAdd(path.trim());
                  setPath('');
                  setShowAdd(false);
                }
              }}
              className="rounded-lg joule-gradient text-white text-sm px-3 py-1.5 font-medium"
            >
              Add
            </button>
            <button
              onClick={() => {
                setPath('');
                setShowAdd(false);
              }}
              className="text-slate-500 hover:text-gray-800 text-sm px-2"
            >
              ✕
            </button>
          </div>
        ) : (
          <>
            <button
              disabled={browsing}
              onClick={async () => {
                setBrowsing(true);
                try {
                  await onBrowse();
                } finally {
                  setBrowsing(false);
                }
              }}
              className="joule-gradient rounded-lg px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60 flex items-center gap-1.5"
            >
              <FolderIcon />
              {browsing ? 'Opening…' : 'Add repo'}
            </button>
          </>
        )}
        {!showAdd && <button onClick={() => setShowAdd(true)} className="text-[11px] text-slate-500 hover:text-gray-800">or path</button>}
        <button aria-label="Agent settings" title="Agent settings" onClick={() => setShowSettings(true)} className="rounded-lg border border-blue-200 px-3 py-1.5 text-blue-700 hover:bg-blue-50">⚙</button>
      </div>
      {showSettings && <AgentSettingsDialog onClose={() => setShowSettings(false)} />}
    </header>
  );
}

function RepoDropdown({
  repos,
  activeRepo,
  onSelect,
}: {
  repos: RepoEntry[];
  activeRepo: string | null;
  onSelect: (id: string) => void;
}) {
  return <SelectDropdown
    options={repos.map((repo) => ({ value: repo.id, label: repo.name, description: repo.path }))}
    value={activeRepo}
    onSelect={onSelect}
    label="Select repo"
    placeholder="Select repo"
    className="min-w-[180px] max-w-[280px]"
  />;
}
