import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Dialog } from './Dialog';
import { HistoryComments } from './HistoryComments';
import type { HistoricalReviewComment } from '../../../src/workspace/revision-comments';
import './review-comments.css';

export interface ReviewComment {
  id: string; selectedText: string; comment: string; contextSnippet: string;
  start: number; end: number;
}

/** Text offsets identify repeated quotes; never move React-owned DOM to highlight it. */
function commentRange(root: HTMLElement, comment: ReviewComment): Range | undefined {
  if (root.textContent?.slice(comment.start, comment.end) !== comment.selectedText) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = document.createRange(); let offset = 0; let started = false;
  while (walker.nextNode()) {
    const node = walker.currentNode; const end = offset + (node.textContent?.length ?? 0);
    if (!started && comment.start < end) { range.setStart(node, comment.start - offset); started = true; }
    if (started && comment.end <= end) { range.setEnd(node, comment.end - offset); return range; }
    offset = end;
  }
}

export function ReviewCommentList({ comments, onEdit, onRemove }: { comments: ReviewComment[]; onEdit?: (item: ReviewComment) => void; onRemove?: (id: string) => void }) {
  if (!comments.length) return null;
  return <section className="ws-comment-list" aria-label="Inline comments"><h3>Inline comments · {comments.length}</h3><ol>{comments.map((item, index) => <li key={item.id}><div><blockquote>{item.selectedText}</blockquote><p>{item.comment}</p></div>{onEdit && <button type="button" aria-label={'Edit comment ' + (index + 1)} onClick={() => onEdit(item)}>Edit</button>}{onRemove && <button type="button" aria-label={'Remove comment ' + (index + 1)} onClick={() => onRemove(item.id)}>Remove</button>}</li>)}</ol></section>;
}

/** One active reviewed document per Workspace detail. The parent scopes drafts by digest. */
export function ReviewableContent({ children, enabled, comments, onChange, historyComments = [], historyExpanded, onHistoryExpandedChange }: { children: ReactNode; enabled: boolean; comments: ReviewComment[]; onChange: (items: ReviewComment[]) => void; historyComments?: HistoricalReviewComment[]; historyExpanded?: boolean; onHistoryExpandedChange?: (expanded: boolean) => void }) {
  const root = useRef<HTMLDivElement>(null);
  const ranges = useRef(new Map<string, Range>());
  const [editing, setEditing] = useState<ReviewComment | null>(null);
  const [text, setText] = useState('');
  const open = (item: ReviewComment) => { setEditing(item); setText(item.comment); };
  useEffect(() => {
    const node = root.current!;
    const paint = () => {
      ranges.current.clear();
      if (enabled) for (const item of comments) { const range = commentRange(node, item); if (range) ranges.current.set(item.id, range); }
      if (typeof Highlight !== 'undefined') CSS.highlights.set('specflow-comments', new Highlight(...ranges.current.values()));
    };
    paint();
    const observer = new MutationObserver(paint);
    observer.observe(node, { subtree: true, childList: true, characterData: true });
    return () => { observer.disconnect(); if (typeof Highlight !== 'undefined') CSS.highlights.delete('specflow-comments'); };
  }, [comments, enabled, children]);

  function select() {
    if (!enabled || editing) return;
    const selection = window.getSelection(); const node = root.current;
    if (!node || !selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!node.contains(range.startContainer) || !node.contains(range.endContainer)) return;
    const selectedText = range.toString();
    if (!selectedText.trim()) return;
    const prefix = document.createRange(); prefix.selectNodeContents(node); prefix.setEnd(range.startContainer, range.startOffset);
    const start = prefix.toString().length; const end = start + selectedText.length;
    const existing = comments.find(item => item.start === start && item.end === end);
    const fullText = node.textContent ?? '';
    selection.removeAllRanges();
    open(existing ?? { id: crypto.randomUUID(), selectedText, comment: '', start, end, contextSnippet: fullText.slice(Math.max(0, start - 60), start) + '【' + selectedText + '】' + fullText.slice(end, end + 60) });
  }
  function save() {
    if (!enabled || !editing || !text.trim()) return;
    const item = { ...editing, comment: text.trim() };
    onChange(comments.some(value => value.id === item.id) ? comments.map(value => value.id === item.id ? item : value) : [...comments, item]);
    setEditing(null);
  }
  return <div className="ws-annotatable">
    {enabled && <p className="ws-comment-hint">Select content to add a comment. Submit your comments with Revise.</p>}
    <div ref={root} onMouseUp={select} onKeyUp={event => { if (event.key === 'Shift') select(); }} onClick={event => {
      if (!enabled || editing || !window.getSelection()?.isCollapsed) return;
      for (const item of comments) {
        if (Array.from(ranges.current.get(item.id)?.getClientRects() ?? []).some(rect => event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom)) { event.preventDefault(); open(item); break; }
      }
    }}>{children}</div>
    {enabled && <ReviewCommentList comments={comments} onEdit={open} onRemove={id => onChange(comments.filter(item => item.id !== id))} />}
    <HistoryComments comments={historyComments} expanded={historyExpanded} onExpandedChange={onHistoryExpandedChange} />
    {editing && <Dialog title={comments.some(item => item.id === editing.id) ? 'Edit comment' : 'Add comment'} className="ws-workspace-dialog ws-comment-dialog" onClose={() => setEditing(null)}>
      <form onSubmit={event => { event.preventDefault(); save(); }}><div className="dialog-body ws-form"><blockquote>{editing.selectedText}</blockquote><label>Comment<textarea data-autofocus rows={4} value={text} onChange={event => setText(event.target.value)} placeholder="Add your revision note…" onKeyDown={event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); save(); } }} /></label><p className="ws-muted">Saving keeps this comment in your current review. It does not start the Agent.</p></div><div className="dialog-footer"><button type="button" onClick={() => setEditing(null)}>Cancel</button>{comments.some(item => item.id === editing.id) && <button type="button" onClick={() => { onChange(comments.filter(item => item.id !== editing.id)); setEditing(null); }}>Remove</button>}<button className="ws-primary" disabled={!enabled || !text.trim()}>Save</button></div></form>
    </Dialog>}
  </div>;
}
