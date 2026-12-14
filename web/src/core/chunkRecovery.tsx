// Recovery from stale code-split chunks after a rebuild/restart, plus React ErrorBoundaries so a view error never blanks the page.
import { Component, lazy, Suspense, useEffect, type ComponentType, type ErrorInfo, type ReactNode } from 'react';
import { onReconnect } from '../connection/connection';
import { SESSION } from './api';

const RELOAD_KEY = 'messenger.chunkReload';
const RELOAD_COOLDOWN_MS = 15_000;
const CHUNK_ERR = /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS for|Loading chunk|ChunkLoadError/i;

export function isChunkError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? '');
  return CHUNK_ERR.test(msg);
}

let pendingReload: Promise<boolean> | null = null;

/**
 * Reloads once to pick up new hashed JS/CSS bundles after a server rebuild.
 * Verifies /api/status is reachable first so we don't reload into a 502 error page mid-restart,
 * and rate-limits reloads via sessionStorage so a persistent error can never loop.
 */
export function tryReloadForNewBuild(): Promise<boolean> {
  if (pendingReload) return pendingReload;
  pendingReload = (async () => {
    if (navigator.onLine === false) return false;
    try {
      const last = Number(sessionStorage.getItem(RELOAD_KEY) || 0);
      if (last && Date.now() - last < RELOAD_COOLDOWN_MS) return false;
    } catch { /* private mode / disabled storage */ }
    try {
      const r = await fetch('/api/status', { headers: { 'X-Session': SESSION }, cache: 'no-store' });
      if (r.status === 401) { location.replace('/login'); return true; }
      if (!r.ok) return false;
    } catch {
      return false;
    }
    try { sessionStorage.setItem(RELOAD_KEY, String(Date.now())); } catch { /* ignore */ }
    location.reload();
    return true;
  })().finally(() => { pendingReload = null; });
  return pendingReload;
}

/** Catches Vite CSS/module preload errors globally (e.g. a stale chunk after rebuild). */
export function installChunkRecovery() {
  // No preventDefault: that would make the import() resolve to undefined, and the view would fail with a
  // confusing TypeError instead of the chunk error that lazyImport and CrashFallback know how to recover from.
  window.addEventListener('vite:preloadError', () => { void tryReloadForNewBuild(); });
}

/** Wraps a dynamic import() so a missing chunk from an older build reloads cleanly instead of crashing. */
export function lazyImport<M>(load: () => Promise<M>): () => Promise<M> {
  return () => load().catch(async err => {
    if (isChunkError(err) && await tryReloadForNewBuild()) {
      return new Promise<M>(() => {}); // stay in Suspense fallback while the browser reloads
    }
    throw err;
  });
}

/** React.lazy for a named export, with stale-chunk recovery. */
export function lazyNamed<M, K extends keyof M>(load: () => Promise<M>, key: K) {
  const safe = lazyImport(load);
  return lazy(async () => ({ default: (await safe())[key] as ComponentType<any> }));
}

export const viewLoading = <div className="empty lazy-loading" role="status">Loading…</div>;

/** A workspace view in the main pane: while it loads it says so, and if it crashes only this pane shows the error. */
export function ViewPane({ visible, children }: { visible: boolean; children: ReactNode }) {
  return <ErrorBoundary scope="pane"><Suspense fallback={visible ? viewLoading : null}>{children}</Suspense></ErrorBoundary>;
}

interface BoundaryProps {
  children: ReactNode;
  scope?: 'app' | 'pane' | 'dialog';
}

export class ErrorBoundary extends Component<BoundaryProps, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('UI error:', error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const scope = this.props.scope ?? 'pane';
    if (scope === 'dialog') return null;
    return <CrashFallback error={error} scope={scope} onReset={() => this.setState({ error: null })} />;
  }
}

function CrashFallback({ error, scope, onReset }: { error: Error; scope: 'app' | 'pane'; onReset: () => void }) {
  const chunk = isChunkError(error);
  // If a chunk failed during a brief server restart (502), auto-reload as soon as the server comes back.
  useEffect(() => {
    if (!chunk) return;
    return onReconnect(() => { void tryReloadForNewBuild(); });
  }, [chunk]);

  return (
    <div className={'empty crash' + (scope === 'app' ? ' crash-app' : '')} role="alert">
      <p className="crash-title">{chunk ? 'This view could not be loaded' : 'Something went wrong'}</p>
      <p className="crash-msg">
        {chunk
          ? 'The app was updated or the server is restarting. Reload to get the latest version.'
          : (error.message || 'An unexpected error occurred.')}
      </p>
      <div className="crash-actions">
        <button type="button" onClick={() => location.reload()}>Reload</button>
        {!chunk && <button type="button" onClick={onReset}>Try again</button>}
      </div>
    </div>
  );
}
