import { ProjectLaunchSettings, harnesses as HARNESSES, permissionName, type Harness as H, type LaunchSettings } from './ProjectLaunchSettings';
import { useEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { DictateButton } from '../voice/DictateButton';
import { api, SESSION } from '../core/api';
import { startTaskRun } from '../agents/herdrClient';
import { isEditable } from '../phone/keyboard';
import { errToast, getState, toast } from '../core/store';
import './projectsnext.css';

// "What next?" on the Projects page: the server (GET/POST /api/projects/next) asks an AI for a short ranked
// list of next tasks (unfinished ones, todos, new ones from goals/projects/repos); here they are reviewed one at
// a time: ▶ Run (creates the task if new, starts a coding agent on it like TaskLaunch), Later, or ✕ Reject.
// The list lives on the server, so closing this while it thinks is fine.

export type Proposal = {
  key: string;
  kind: 'continue' | 'todo' | 'new';
  taskId?: number;
  project: string; title: string;
  body?: string; doneWhen?: string; repo?: string;
  harness: 'claude-code' | 'codex' | 'antigravity'; model?: string;
  why: string;
  effort?: 'small' | 'medium' | 'large';
  needsUser?: string;
};
export type NextState = { state: 'idle' | 'thinking' | 'ready' | 'error'; error?: string; generated?: string; hint?: string; proposals: Proposal[] };
type Action = 'started' | 'rejected' | 'later';

const FRESH_MS = 6 * 3600e3;
const KIND: Record<Proposal['kind'], string> = { continue: 'Continue', todo: 'To do', new: 'New' };
const EFFORT: Record<string, string> = { small: 'Small', medium: 'Medium', large: 'Large' };
// "Not now" is what Later is for; a reject reason says why it should never come back
const REASONS = ['Not needed', 'Already done', 'Bad idea'];
const toH = (h?: string): H => (h === 'codex' ? 'codex' : h === 'antigravity' || h === 'agy' ? 'agy' : 'claude');

/** Write calls: the same CSRF header as startTaskRun (herdrCSRF on the server). */
async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Messenger': '1', 'X-Session': SESSION }, body: JSON.stringify(body) });
  if (r.status === 401) { location.replace('/login'); throw new Error('Unauthorized'); }
  if (!r.ok) throw new Error((await r.text()).trim().slice(0, 300) || r.statusText);
  return r.json();
}

// ---------- shared state: the header button and the panel both read it ----------
const useNext = create<{ st: NextState | null; open: boolean; asking: boolean }>(() => ({ st: null, open: false, asking: false }));
const setNext = (st: NextState) => { useNext.setState({ st: { ...st, proposals: st.proposals ?? [] } }); if (st.state === 'thinking') schedulePoll(); };
let pollTimer = 0;
function schedulePoll() {
  if (pollTimer) return;
  pollTimer = window.setTimeout(async () => {
    pollTimer = 0;
    try { setNext(await api<NextState>('/api/projects/next')); } catch { schedulePoll(); }
  }, 2000);
}
const fetchNext = () => api<NextState>('/api/projects/next').then(setNext);
async function ask(hint: string) {
  useNext.setState({ asking: true });
  try { setNext(await post<NextState>('/api/projects/next', { hint: hint.trim() || undefined })); } catch (e) { errToast('What next: ')(e); }
  useNext.setState({ asking: false });
}
/** Takes the proposal off the list right away, then tells the server. */
async function decide(key: string, action: Action, reason?: string) {
  const st = useNext.getState().st;
  if (st) useNext.setState({ st: { ...st, proposals: st.proposals.filter(p => p.key !== key) } });
  try { setNext(await post<NextState>('/api/projects/next/decide', { key, action, reason: reason?.trim() || undefined })); } catch (e) { errToast('What next: ')(e); }
}
const isFresh = (st: NextState | null) => !!st && st.state === 'ready' && !!st.proposals.length && !!st.generated && Date.now() - new Date(st.generated).getTime() < FRESH_MS;
export const openNext = () => useNext.setState({ open: true });
const closeNext = () => useNext.setState({ open: false });

/** The header button ("w"): shows a dot while it thinks, the count when a fresh list waits. */
export function NextButton({ visible, liveIds }: { visible: boolean; liveIds: Set<number> }) {
  const { st, open } = useNext();
  useEffect(() => {
    if (!visible) return;
    void fetchNext().catch(() => { /* the endpoint may not exist yet */ });
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.key !== 'w') return;
      if (isEditable(document.activeElement) || getState().dialog) return;
      e.preventDefault();
      useNext.setState(s => ({ open: !s.open }));
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [visible]);
  // the same count the panel shows (tasks an agent is busy on are skipped there)
  const n = isFresh(st) ? st!.proposals.filter(p => !p.taskId || !liveIds.has(p.taskId)).length : 0;
  return (
    <button type="button" className={'pn-btn primary' + (open ? ' on' : '')} aria-pressed={open} title="What next? Suggested next tasks, one at a time (w)"
      onClick={() => useNext.setState({ open: !open })}>
      What next?{st?.state === 'thinking' ? <i className="pn-dot" aria-label="thinking" /> : n > 0 ? <span className="pn-n">{n}</span> : null}
    </button>
  );
}

/** The review panel at the top of the Projects page. liveIds: tasks an agent is on now (they are skipped). */
export function NextPanel({ visible, liveIds, onChanged }: { visible: boolean; liveIds: Set<number>; onChanged: () => void }) {
  const { st, open, asking } = useNext();
  const [review, setReview] = useState(false); // showing the cards (vs. the ask box)
  const [hint, setHint] = useState('');
  const hintRef = useRef<HTMLTextAreaElement>(null);
  const list = useMemo(() => (st?.proposals ?? []).filter(p => !p.taskId || !liveIds.has(p.taskId)), [st, liveIds]);

  const box = useRef<HTMLElement>(null);
  // on open: straight onto a fresh list, else the ask box; at the top of the page
  useEffect(() => {
    if (!open) return;
    setReview(isFresh(useNext.getState().st));
    // focus moves into the panel (not left on the header button), so Enter / L / X act on the card
    requestAnimationFrame(() => { box.current?.scrollIntoView({ block: 'nearest' }); box.current?.focus({ preventScroll: true }); });
  }, [open]);
  // Esc closes it (the cards handle their own Esc first)
  useEffect(() => {
    if (!open || !visible) return;
    const f = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || getState().dialog) return;
      const a = document.activeElement;
      if (isEditable(a) && !a?.closest('.pn')) return;
      e.preventDefault(); closeNext();
    };
    addEventListener('keydown', f);
    return () => removeEventListener('keydown', f);
  }, [open, visible]);
  // a list that just arrived opens onto the cards
  const gen = st?.generated;
  const prevState = useRef(st?.state);
  useEffect(() => {
    if ((prevState.current === 'thinking' || prevState.current === undefined) && isFresh(st)) setReview(true);
    prevState.current = st?.state;
  }, [st?.state, gen]);

  if (!open || !visible) return null;
  const thinking = st?.state === 'thinking';
  const doAsk = () => { setReview(false); void ask(hint); };
  return (
    <section ref={box} className="pn" aria-label="What next" tabIndex={-1}>
      <div className="pn-top">
        <b>What next?</b>
        {st?.generated && !thinking && review && <span className="pn-sub">{ago(st.generated)}{st.hint ? ' · “' + st.hint + '”' : ''}</span>}
        <span className="grow" />
        {review && !thinking && <button type="button" className="pn-ghost" onClick={() => setReview(false)} title="Ask for a new list">↻<span className="pn-hide-s"> Ask again</span></button>}
        <button type="button" className="pn-ghost pn-x" onClick={closeNext} aria-label="Close" title="Close (Esc) — the list stays on the server">✕</button>
      </div>
      {thinking ? (
        <div className="pn-think" role="status">
          <span className="pn-spin" aria-hidden />
          <div>
            <div>Looking at your goals, projects and repos…</div>
            <div className="pn-sub">Usually 30–90 s. You can close this — it keeps going and the button shows when it is ready.</div>
          </div>
        </div>
      ) : review && st ? (
        list.length ? <Cards key={gen} list={list} onChanged={onChanged} />
          : <div className="pn-empty">
            <div>{st.state === 'error' ? 'It did not work: ' + (st.error || 'unknown error') : 'Nothing left to review.'}</div>
            <button type="button" className="primary pn-big" onClick={() => setReview(false)}>↻ Ask again</button>
          </div>
      ) : (
        <form className="pn-ask" onSubmit={e => { e.preventDefault(); doAsk(); }}>
          {st?.state === 'error' && <div className="pn-err">Last try failed: {st.error || 'unknown error'}</div>}
          <div className="pj-dict-row">
            <textarea ref={hintRef} rows={1} value={hint} placeholder="Anything in mind? e.g. “only messenger”, “something small” (optional)"
              onChange={e => setHint(e.target.value)} disabled={asking}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doAsk(); } }} />
            <DictateButton value={hint} onText={setHint} field={hintRef} source="projects" disabled={asking} />
          </div>
          <div className="pn-row">
            <button type="submit" className="primary pn-big" disabled={asking}>{asking ? '…' : 'Ask'}</button>
            {st && st.proposals.length > 0 && <button type="button" className="pn-big" onClick={() => setReview(true)}>
              Review the last list ({list.length})</button>}
          </div>
        </form>
      )}
    </section>
  );
}

const ago = (iso: string) => {
  const d = (Date.now() - new Date(iso).getTime()) / 1000;
  if (!(d >= 0)) return '';
  return d < 90 ? 'just now' : d < 3600 ? Math.round(d / 60) + ' min ago' : d < 86400 ? Math.round(d / 3600) + ' h ago' : Math.round(d / 86400) + ' d ago';
};

function Cards({ list, onChanged }: { list: Proposal[]; onChanged: () => void }) {
  const [idx, setIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [more, setMore] = useState(false);
  const [reason, setReason] = useState('');
  const reasonRef = useRef<HTMLTextAreaElement>(null);
  // per-proposal harness/model edits, and ids of tasks created for "new" ones (so a retry does not add it twice)
  const [over, setOver] = useState<Record<string, LaunchSettings>>({});
  const created = useRef<Record<string, number>>({});
  const total = useRef(list.length);
  const done = useRef(0);
  total.current = Math.max(total.current, list.length + done.current);
  const i = Math.min(idx, list.length - 1);
  const p = list[i];
  const h = over[p.key]?.harness ?? toH(p.harness);
  const effort = over[p.key]?.effort ?? '';
  const permissions = over[p.key]?.permissions ?? '';
  const model = over[p.key]?.model ?? (p.model || localStorage.getItem('projects.model.' + h) || '');
  const chrome = h === 'claude' && (over[p.key]?.chrome ?? (localStorage.getItem('projects.chrome') === '1'));

  useEffect(() => { setMore(false); setRejecting(false); setReason(''); }, [p.key]);

  const after = () => { done.current++; }; // the decided card leaves the list, so the same index shows the next one
  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      let id = p.taskId ?? created.current[p.key];
      if (!id) {
        id = (await api<{ id: number }>('/api/projects/tasks', { project: p.project, title: p.title, body: p.body ?? '', doneWhen: p.doneWhen ?? '', repo: p.repo ?? '' })).id;
        created.current[p.key] = id;
        onChanged();
      }
      const r = await startTaskRun(id, { harness: h, effort, permissions, model: model.trim(), chrome });
      if (r.firstMessage && !r.firstMessage.sent) toast('Started, but the task was not sent: ' + (r.firstMessage.reason ?? '?'));
      after();
      await decide(p.key, 'started');
      onChanged();
    } catch (e) { errToast('Run: ')(e); }
    setBusy(false);
  };
  const later = () => { if (busy) return; after(); void decide(p.key, 'later'); toast('Later: ' + p.title); };
  const reject = (why: string) => {
    if (busy) return;
    after();
    void decide(p.key, 'rejected', why).then(() => { if (p.taskId) onChanged(); });
    toast('Rejected' + (p.taskId ? ' — #' + p.taskId + ' dropped' : '') + ': ' + p.title);
  };

  // keys: Enter run · l later · x reject (then 1-3 a reason, Enter) · ←/→ browse · d details · Esc close
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = e => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || getState().dialog) return;
    const act = document.activeElement as HTMLElement | null;
    const inField = isEditable(act);
    if (inField && !act?.closest('.pn')) return; // typing elsewhere on the page (quick add)
    if (e.key === 'Escape') {
      e.preventDefault();
      if (rejecting) { setRejecting(false); (document.activeElement as HTMLElement | null)?.blur(); } else closeNext();
      return;
    }
    if (inField || act?.closest('.project-launch-settings')) return;
    const k = e.key.toLowerCase();
    if (rejecting) {
      const n = Number(e.key);
      if (n >= 1 && n <= REASONS.length) { e.preventDefault(); reject(REASONS[n - 1]); }
      else if (k === 'enter' || k === 'x') { e.preventDefault(); reject(reason); }
      return;
    }
    if (k === 'enter') { if (act && /^(BUTTON|SELECT|A|SUMMARY)$/.test(act.tagName)) return; /* the focused control's own Enter */ e.preventDefault(); void run(); }
    else if (k === 'l') { e.preventDefault(); later(); }
    else if (k === 'x') { e.preventDefault(); setRejecting(true); }
    else if (k === 'd') { e.preventDefault(); setMore(m => !m); }
    else if (e.key === 'ArrowRight' || e.key === 'j') { e.preventDefault(); setIdx(Math.min(i + 1, list.length - 1)); }
    else if (e.key === 'ArrowLeft' || e.key === 'k') { e.preventDefault(); setIdx(Math.max(i - 1, 0)); }
  };
  useEffect(() => {
    const f = (e: KeyboardEvent) => keys.current(e);
    addEventListener('keydown', f);
    return () => removeEventListener('keydown', f);
  }, []);

  // swipe: left = later, right = next card (browsing)
  const touch = useRef<{ x: number; y: number } | null>(null);
  const [dx, setDx] = useState(0);
  const onTouchStart = (e: React.TouchEvent) => { if (!rejecting && !more) touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }; };
  const onTouchMove = (e: React.TouchEvent) => {
    const t = touch.current; if (!t) return;
    const x = e.touches[0].clientX - t.x, y = e.touches[0].clientY - t.y;
    if (Math.abs(y) > Math.abs(x) && Math.abs(dx) < 10) { touch.current = null; setDx(0); return; }
    setDx(x);
  };
  const onTouchEnd = () => {
    if (touch.current && dx < -90) later();
    else if (touch.current && dx > 90) setIdx(list.length > 1 ? (i + 1) % list.length : i);
    touch.current = null; setDx(0);
  };

  return (
    <div className="pn-cardwrap">
      <div className="pn-nav">
        <button type="button" className="pn-ghost" disabled={i === 0} onClick={() => setIdx(i - 1)} aria-label="Previous">‹</button>
        <span className="pn-count">{done.current + i + 1} of {total.current}</span>
        <button type="button" className="pn-ghost" disabled={i >= list.length - 1} onClick={() => setIdx(i + 1)} aria-label="Next">›</button>
      </div>
      <article className={'pn-card ' + p.kind} onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd}
        style={dx ? { transform: 'translateX(' + dx + 'px)', opacity: Math.max(.4, 1 - Math.abs(dx) / 300) } : undefined}>
        <div className="pn-tags">
          <span className={'pn-kind ' + p.kind}>{KIND[p.kind] || p.kind}</span>
          <span className="pn-proj">{p.project}</span>
          {p.taskId && <span className="pn-id">#{p.taskId}</span>}
          {p.effort && <span className={'pn-effort ' + p.effort}>{EFFORT[p.effort] || p.effort}</span>}
        </div>
        <h3 className="pn-title">{p.title}</h3>
        <p className="pn-why">{p.why}</p>
        {p.needsUser && <div className="pn-needs" role="note">⚠ Needs you: {p.needsUser}</div>}
        <button type="button" className="pn-more" aria-expanded={more} onClick={() => setMore(m => !m)}>{more ? '▾ Less' : '▸ Details'}<span className="pn-sub"> · {HARNESSES[h]}{chrome ? ' + Browser' : ''}{model ? ' · ' + model : ''}{effort && ' · ' + effort}{permissions && ' · ' + permissionName(permissions)}</span></button>
        {more && (
          <div className="pn-details">
            {p.body && <p className="pn-body">{p.body}</p>}
            {p.doneWhen && <p><b>Done when:</b> {p.doneWhen}</p>}
            {p.repo && <p className="pn-sub">Repo: <code>{p.repo}</code></p>}
            <div className="pn-launch">
              <ProjectLaunchSettings value={{ harness: h, model, effort, chrome, permissions }} busy={busy}
                modelFor={next => next === toH(p.harness) ? p.model || '' : localStorage.getItem('projects.model.' + next) || ''}
                onChange={next => setOver(o => ({ ...o, [p.key]: next }))} />
            </div>
          </div>
        )}
      </article>
      {rejecting ? (
        <div className="pn-reject">
          <div className="pn-row pn-reasons">
            {REASONS.map((r, n) => <button key={r} type="button" className="pn-big" onClick={() => reject(r)} title={'Reject: ' + r + ' (' + (n + 1) + ')'}>{r}</button>)}
          </div>
          <div className="pj-dict-row">
            <textarea ref={reasonRef} rows={1} value={reason} placeholder="Or say why (optional)" onChange={e => setReason(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); reject(reason); } }} />
            <DictateButton value={reason} onText={setReason} field={reasonRef} source="projects" />
          </div>
          <div className="pn-row">
            <button type="button" className="pn-big ui-danger pn-rej" onClick={() => reject(reason)}>✕ Reject{p.taskId ? ' (drops #' + p.taskId + ')' : ''}</button>
            <button type="button" className="pn-big" onClick={() => setRejecting(false)}>Cancel</button>
          </div>
        </div>
      ) : (
        <div className="pn-acts">
          <button type="button" className="primary pn-run" disabled={busy} onClick={() => void run()} title="Start a coding agent on it (Enter)">{busy ? 'Starting…' : '▶ Run'}</button>
          <button type="button" className="pn-later" disabled={busy} onClick={later} title="Not now: not suggested again for 3 days (L, or swipe left)">Later</button>
          <button type="button" className="pn-rej" disabled={busy} onClick={() => setRejecting(true)} title="Never suggest it again (X)">✕ Reject</button>
        </div>
      )}
      <div className="pn-keys">{rejecting ? '1–3 pick a reason · Enter reject · Esc cancel' : 'Enter run · L later · X reject · ←/→ browse · D details · Esc close'}</div>
    </div>
  );
}
