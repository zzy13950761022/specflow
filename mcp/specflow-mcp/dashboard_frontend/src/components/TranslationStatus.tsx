import type { ReadingTranslation } from '../../../src/workspace/language-service';
export function TranslationStatus({ source, translation, original, onRetry, versioned = false }: { source?: 'draft' | 'archived'; translation?: ReadingTranslation; original: string; onRetry(): void; versioned?: boolean }) {
  if (versioned && source === 'archived') return translation?.status === 'failed' ? <div className="ws-translation-failure" role="alert"><p>Translation failed. {translation.error}</p><button onClick={onRetry}>Retry translation</button></div> : null;
  return <div className="ws-muted" aria-live="polite">
    <span>{source === 'archived' ? translation?.status === 'translated' ? '归档译文' : 'Archived original' : '草稿原文'}</span>
    {translation?.status === 'failed' && <p role="alert">Translation failed. Showing original content. {translation.error}<button onClick={onRetry}>Retry translation</button></p>}
    {translation?.status === 'translated' && <details><summary>English original</summary><pre>{original}</pre></details>}
  </div>;
}
