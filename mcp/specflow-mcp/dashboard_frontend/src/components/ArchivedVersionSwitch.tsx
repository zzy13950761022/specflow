export type ArchivedVersion = 'original' | 'translated';
export function ArchivedVersionSwitch({ value, onChange }: { value: ArchivedVersion; onChange(value: ArchivedVersion): void }) {
  return <div className="ws-version-switch" role="group" aria-label="Archived content version">
    <button aria-pressed={value === 'original'} onClick={() => onChange('original')}>Original Ver</button>
    <button aria-pressed={value === 'translated'} onClick={() => onChange('translated')}>Translated Ver</button>
  </div>;
}
