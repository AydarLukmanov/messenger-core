import { useEffect, useRef } from 'react';
import { create } from 'zustand';
import './ui.css';

// The one toast line at the top of the page. store.ts's toast()/errToast() call showToast(); an optional action button
// (e.g. Undo) keeps it up longer, and hovering or focusing it pauses the timer.

export interface ToastAction { label: string; run: () => void }
export interface ToastOpts {
  /** A button in the toast, e.g. { label: 'Undo', run }. Clicking it runs it and hides the toast. */
  action?: ToastAction;
  /** How long it shows (ms). Default 4 s, 8 s with an action. */
  ms?: number;
  kind?: 'info' | 'error';
}

interface T { id: number; msg: string; kind: 'info' | 'error'; action?: ToastAction; ms: number }
const useToast = create<{ t: T | null }>(() => ({ t: null }));
let seq = 0;

export function showToast(msg: string, opts: ToastOpts = {}) {
  useToast.setState({ t: msg ? { id: ++seq, msg, kind: opts.kind || 'info', action: opts.action, ms: opts.ms ?? (opts.action ? 8000 : 4000) } : null });
}
export const hideToast = () => useToast.setState({ t: null });

export function ToastHost() {
  const t = useToast(s => s.t);
  const timer = useRef(0), paused = useRef(false);
  const arm = () => {
    clearTimeout(timer.current);
    if (t && !paused.current) { const id = t.id; timer.current = window.setTimeout(() => { if (useToast.getState().t?.id === id) hideToast(); }, t.ms); }
  };
  useEffect(() => { arm(); return () => clearTimeout(timer.current); }, [t?.id]);
  const pause = (p: boolean) => { paused.current = p; if (p) clearTimeout(timer.current); else arm(); };
  return (
    <div id="toast" className={'ui-toast' + (t ? ' show ' + t.kind : '')} role={t?.kind === 'error' ? 'alert' : 'status'} aria-live="polite"
      onMouseEnter={() => pause(true)} onMouseLeave={() => pause(false)} onFocus={() => pause(true)} onBlur={() => pause(false)}>
      {t && <>
        <span className="ui-toast-msg">{t.msg}</span>
        {t.action && <button type="button" className="ui-toast-act" onClick={() => { const run = t.action!.run; hideToast(); run(); }}>{t.action.label}</button>}
      </>}
    </div>
  );
}
