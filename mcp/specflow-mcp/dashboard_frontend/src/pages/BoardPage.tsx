import { SortIcon } from '../components/icons';
import { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { Board } from '../components/Board';
import { NewSpec } from '../components/NewSpec';
import { PromptsPanel } from '../components/PromptsPanel';
import { TabButton } from '../components/TabButton';
import { SelectDropdown } from '../components/SelectDropdown';
import { useAppState } from '../context/AppContext';
import { filterSpecs, readBoardFilters, writeBoardFilters, type BoardFilters } from '../lib/board';
import { STAGE_IDS, STAGE_LABELS } from '../types';

export function BoardPage() {
  const { activeRepo, specs, setError, setActiveRepo, refreshSpecs } = useAppState();
  const [view, setView] = useState<'board' | 'prompts'>('board');
  const [creating, setCreating] = useState(false);
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const filters = readBoardFilters(params);
  const visible = filterSpecs(specs, filters);
  const update = (patch: Partial<BoardFilters>) => setParams(writeBoardFilters({ ...filters, ...patch }), { replace: true });
  if (!activeRepo) return <div className="glass rounded-2xl flex-1 grid place-items-center text-slate-500">Add or select a repository to begin.</div>;
  return <>
    <div className="flex flex-wrap items-center gap-3">
      {view === 'board' && <div className="glass rounded-2xl p-3 flex flex-1 min-w-0 flex-wrap items-center gap-2" role="search" aria-label="Filter specs">
        <input aria-label="Search specs" placeholder="Search ticket or title" type="search" value={filters.query} onChange={(e) => update({ query: e.target.value })} className="toolbar-control flex-1 min-w-48" />
        <SelectDropdown label="Filter status" value={filters.status} onSelect={(status) => update({ status })} options={[{ value: '', label: 'All statuses' }, ...['ready', 'running', 'waiting_review', 'failed', 'paused', 'completed'].map((value) => ({ value, label: value.replaceAll('_', ' ') }))]} />
        <SelectDropdown label="Filter stage" value={filters.stage} onSelect={(stage) => update({ stage })} options={[{ value: '', label: 'All stages' }, ...STAGE_IDS.map((id) => ({ value: id, label: STAGE_LABELS[id] }))]} />
        <SelectDropdown label="Filter workflow" value={filters.workflow} onSelect={(workflow) => update({ workflow })} options={[{ value: '', label: 'All workflows' }, { value: 'standard', label: 'Standard feature' }, { value: 'bugfix', label: 'Bug fix' }, { value: 'documentation', label: 'Documentation' }]} />
        <SelectDropdown label="Sort specs" value={filters.sort} onSelect={(sort) => update({ sort })} options={[{ value: 'updated', label: 'Recently updated' }, { value: 'created', label: 'Recently created' }, { value: 'ticket', label: 'Ticket ID' }]} icon={<SortIcon />} />
        <button onClick={() => setParams({}, { replace: true })} className="rounded-lg border border-blue-200 px-3 py-1.5 text-sm text-blue-700 hover:bg-blue-50 whitespace-nowrap">Clear</button>
        <span role="status" className="text-xs text-slate-500 whitespace-nowrap">{visible.length} of {specs.length} specs</span>
      </div>}
      <div className="ml-auto flex shrink-0 items-center gap-3">
        <button onClick={() => setCreating(true)} className="joule-gradient rounded-lg px-4 py-2 text-sm font-medium text-white">Create Spec</button>
        <div className="flex glass rounded-xl overflow-hidden"><TabButton active={view === 'board'} onClick={() => setView('board')}>Board</TabButton><TabButton active={view === 'prompts'} onClick={() => setView('prompts')}>Prompts</TabButton></div>
      </div>
    </div>
    {view === 'board' && <>
      {specs.length > 0 && visible.length === 0 ? <div className="glass rounded-2xl flex-1 grid place-items-center text-slate-500 text-sm">No specs match your filters.</div> : <Board repoId={activeRepo} specs={visible} />}
    </>}
    {view === 'prompts' && <PromptsPanel repoId={activeRepo} onError={setError} />}
    {creating && <NewSpec activeRepo={activeRepo} onClose={() => setCreating(false)} onCreate={async (repoId, ticketId, title, options) => {
      const created = await api.createSpec(repoId, ticketId, title, options);
      setActiveRepo(repoId);
      await refreshSpecs(repoId);
      setCreating(false);
      const search = params.toString();
      navigate('/repos/' + encodeURIComponent(repoId) + '/specs/' + encodeURIComponent(created.ticketId) + (search ? '?' + search : ''));
    }} />}
  </>;
}
