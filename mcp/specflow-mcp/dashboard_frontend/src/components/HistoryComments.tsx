import type { HistoricalReviewComment } from '../../../src/workspace/revision-comments';

/** This disclosure is outside the selectable document and never offers edit actions. */
export function HistoryComments({ comments, expanded, onExpandedChange }: { comments: HistoricalReviewComment[]; expanded?: boolean; onExpandedChange?: (expanded: boolean) => void }) {
  if (!comments.length) return null;
  return <details className="ws-history-comments" aria-label="History comments" open={expanded} onToggle={onExpandedChange ? event => onExpandedChange(event.currentTarget.open) : undefined}>
    <summary>{'History comments · ' + comments.length}</summary>
    <ol>{comments.map(item => <li key={item.id}>
      <div className="ws-history-comment-meta"><span>{'Submitted for Revision ' + item.submittedRevision}</span><time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time></div>
      {item.selectedText && <blockquote>{item.selectedText}</blockquote>}
      <div className="ws-history-comment-feedback">
        <span>意见</span>
        <p>{item.comment}</p>
      </div>
      <div className="ws-history-comment-result">
        <span>{item.resultRevision === undefined ? '修改结果' : '修改结果 · Revision ' + item.resultRevision}</span>
        <p>{item.result ?? '未返回处理结果'}</p>
      </div>
    </li>)}</ol>
  </details>;
}
