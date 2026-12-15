import { useContext, useLayoutEffect, useRef } from 'react';
import { UNSAFE_NavigationContext, useLocation } from 'react-router-dom';

/** BrowserRouter has no data-router blocker; protect its navigator and native POPs. */
export function usePromptNavigationGuard(dirty: boolean, busy: boolean, discard: () => void) {
  const { navigator } = useContext(UNSAFE_NavigationContext);
  const location = useLocation();
  const current = useRef({ dirty, busy, discard });
  current.current = { dirty, busy, discard };
  const index = useRef<number>(window.history.state?.idx ?? 0);
  useLayoutEffect(() => { index.current = window.history.state?.idx ?? index.current; }, [location]);
  useLayoutEffect(() => {
    const allow = () => {
      const state = current.current;
      if (state.busy) return false;
      if (!state.dirty) return true;
      if (!window.confirm('Discard unsaved template changes? Choose Cancel to keep editing.')) return false;
      state.discard(); return true;
    };
    const push = navigator.push, replace = navigator.replace, go = navigator.go;
    navigator.push = (...args) => { if (allow()) push.apply(navigator, args); };
    navigator.replace = (...args) => { if (allow()) replace.apply(navigator, args); };
    // Native back/forward are handled below, so go must not prompt twice.
    navigator.go = (...args) => go.apply(navigator, args);
    let restoring = false;
    let approvedTraversal = false;
    // The Navigation API fires before POP and lets modern browsers cancel a
    // same-document traversal before BrowserRouter receives the new location.
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    const traverse = (event: Event) => {
      if ((event as Event & { navigationType?: string }).navigationType !== 'traverse' || !event.cancelable) return;
      if (!allow()) event.preventDefault(); else approvedTraversal = true;
    };
    navigation?.addEventListener('navigate', traverse);
    const pop = (event: PopStateEvent) => {
      const next = event.state?.idx;
      if (restoring) { restoring = false; event.stopImmediatePropagation(); return; }
      if (approvedTraversal || allow()) { approvedTraversal = false; if (typeof next === 'number') index.current = next; return; }
      event.stopImmediatePropagation();
      if (typeof next === 'number' && next !== index.current) {
        restoring = true; window.history.go(index.current - next);
      }
    };
    const unload = (event: BeforeUnloadEvent) => {
      if (current.current.dirty || current.current.busy) { event.preventDefault(); event.returnValue = ''; }
    };
    window.addEventListener('popstate', pop, true);
    window.addEventListener('beforeunload', unload);
    return () => {
      navigator.push = push; navigator.replace = replace; navigator.go = go;
      navigation?.removeEventListener('navigate', traverse);
      window.removeEventListener('popstate', pop, true); window.removeEventListener('beforeunload', unload);
    };
  }, [navigator]);
}
