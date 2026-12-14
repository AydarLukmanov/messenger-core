import { useEffect, useRef, useState } from 'react';
import { create as createStore } from 'zustand';
import { api } from '../core/api';
import { startTaskRun } from '../agents/herdrClient';
import { go } from '../core/router';
import { errToast, getState, switchMode, toast } from '../core/store';
import { Dialog } from '../ui';
import { ProjectLaunchSettings, harnesses, launchLabel, runRequest, savedLaunchSettings, useLaunchSettings, type Harness } from '../projects/ProjectLaunchSettings';
import { GPTDictation, unlockAudio, type VoiceState } from './voice';
import './quickdictate.css';

// One 🗣 button in the top bar beside ☰ (computer: the workspace bar; phone: the list's header) and ⌥D: speak first, decide later. Recording starts at the tap; meanwhile you
// pick the project (default: the last one picked here or on Projects, localStorage pj.project) and the task is
// created there with the dictated text (POST /api/projects/tasks → pm add). Saved in Dictations as "Quick".
// Only when the user presses "✨ Sort it out" does the text go to POST /api/projects/triage (a fast Claude model or
// DeepSeek, picked beside the button and remembered in localStorage qd.engine; with every project's
// description and ~/projects/routing.md), which suggests the project, title, repo, harness and model; fields the
// user changed by hand are kept. "▶ Run" opens the same launch picker as Projects (ProjectLaunchSettings: harness,
// model, browser, effort, permissions, presets; shared saved choices) and starts the agent on the new task.

type Project = { name: string; todo: number };
type Task = { project: string; repo?: string; updated: string };
type All = { missing?: boolean; projects: Project[]; tasks: Task[] };
type Triage = { project: string; title: string; doneWhen?: string; repo?: string; harness: string; model?: string; reason?: string };
/** triage.go names the harnesses as pm runs do; the launch picker uses its short ids */
const triageHarness: Record<string, Harness> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' };
type Engine = 'claude' | 'deepseek';
const engines: Record<Engine, string> = { claude: 'Claude', deepseek: 'DeepSeek' };

/** Title: the first sentence, cut at ~80 chars on a word. */
function titleOf(text: string) {
  const t = text.trim().replace(/\s+/g, ' ');
  const s = (t.match(/^.+?[.!?](?=\s|$)/)?.[0] || t).replace(/[.!?]$/, '');
  if (s.length <= 80) return s;
  const cut = s.slice(0, 80);
  return cut.slice(0, cut.lastIndexOf(' ') > 40 ? cut.lastIndexOf(' ') : 80) + '…';
}

const useOpen = createStore<{ open: boolean }>(() => ({ open: false }));
const setOpen = (open: boolean) => useOpen.setState({ open });

/** The 🗣 button: placed in the top bars (App.tsx), never floating over the page. */
export function QuickDictateButton() {
  return <button className="qdict" type="button" title="Dictate a task: speak, then pick the project (⌥D)" aria-label="Dictate a task"
    onClick={() => { unlockAudio(); setOpen(true); }}>🗣</button>;
}

/** ⌥D anywhere, and the dialog. */
export function QuickDictate() {
  const open = useOpen(s => s.open);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyD') { e.preventDefault(); setOpen(true); }
    };
    addEventListener('keydown', key, true);
    return () => removeEventListener('keydown', key, true);
  }, []);
  return open ? <QuickDictateDialog onClose={() => setOpen(false)} /> : null;
}

function QuickDictateDialog({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState('');
  const [title, setTitle] = useState('');
  const [titleEdited, setTitleEdited] = useState(false);
  const [state, setVState] = useState<VoiceState>('off');
  const [level, setLevel] = useState(0);
  const [all, setAll] = useState<All | null>(null);
  const [proj, setProj] = useState(() => { try { return localStorage.getItem('pj.project') || ''; } catch { return ''; } });
  const [busy, setBusy] = useState(false);
  const [projEdited, setProjEdited] = useState(false);
  const [launch, saveLaunch, setLaunch] = useLaunchSettings();
  const [runOpen, setRunOpen] = useState(false);
  const [runEdited, setRunEdited] = useState(false);
  const [tri, setTri] = useState<Triage | null>(null);
  const [triaging, setTriaging] = useState(false);
  const [engine, setEngine] = useState<Engine>(() => { try { return localStorage.getItem('qd.engine') === 'deepseek' ? 'deepseek' : 'claude'; } catch { return 'claude'; } });
  const triedText = useRef('');
  const triSeq = useRef(0);
  const dict = useRef<GPTDictation | null>(null);
  const base = useRef('');
  const textRef = useRef(text);
  textRef.current = text;

  const join = (t: string) => { const b = base.current; return !t ? b : b && !/\s$/.test(b) ? b + ' ' + t : b + t; };
  const start = () => {
    unlockAudio();
    if (dict.current) return;
    base.current = textRef.current;
    const d: GPTDictation = new GPTDictation(
      t => setText(join(t)),
      (s, info) => { setVState(s); if (s === 'error') toast('🗣 ' + info); if ((s === 'off' || s === 'error') && dict.current === d) { dict.current = null; setLevel(0); } },
      t => setText(join(t)),
      v => setLevel(v));
    d.source = 'quick';
    dict.current = d;
    void d.start();
  };
  const stop = () => dict.current?.stop();

  useEffect(() => {
    start(); // recording starts with the tap that opened it
    api<All>('/api/projects').then(setAll, errToast('Projects: '));
    return () => { dict.current?.stop(); };
  }, []);

  useEffect(() => { if (!titleEdited) setTitle(titleOf(text)); }, [text, titleEdited]);

  /** Ask the server which project / harness / model this is; fields edited by hand stay as they are. */
  const triage = async () => {
    const t = textRef.current.trim();
    if (!t) return;
    triedText.current = t;
    const seq = ++triSeq.current;
    setTriaging(true);
    try {
      const r = await api<Triage>('/api/projects/triage', { text: t, engine });
      if (seq !== triSeq.current) return;
      setTri(r);
      if (r.project) setProj(p => (projEditedRef.current ? p : r.project));
      if (r.title && !titleEditedRef.current) { setTitle(r.title); }
      const h = triageHarness[r.harness];
      if (!runEditedRef.current && h) {
        // the suggestion picks harness and model; effort, permissions and browser stay as last saved for that harness
        const base = savedLaunchSettings();
        setLaunch({ ...base, harness: h, model: r.model || '', effort: localStorage.getItem('projects.effort.' + h) || '',
          permissions: h === base.harness ? base.permissions : localStorage.getItem('projects.permissions.' + h) || '' });
      }
    } catch (e) {
      if (seq === triSeq.current) { triedText.current = ''; toast('Could not sort it out: ' + (e instanceof Error ? e.message : e)); }
    } finally {
      if (seq === triSeq.current) setTriaging(false);
    }
  };
  const projEditedRef = useRef(projEdited); projEditedRef.current = projEdited;
  const titleEditedRef = useRef(titleEdited); titleEditedRef.current = titleEdited;
  const runEditedRef = useRef(runEdited); runEditedRef.current = runEdited;

  // the projects, most recently active first; the remembered one is the default
  const projects = all ? [...all.projects].sort((a, b) => {
    const last = (p: string) => all.tasks.find(t => t.project === p)?.updated || '';
    return last(b.name).localeCompare(last(a.name));
  }) : [];
  const selected = projects.some(p => p.name === proj) ? proj : projects[0]?.name || '';
  const repoOf = (p: string) => { const r = new Set(all?.tasks.filter(t => t.project === p && t.repo).map(t => t.repo!)); return r.size === 1 ? [...r][0] : ''; };

  const live = state === 'live' || state === 'starting';
  const ready = Boolean(selected && (title.trim() || text.trim()));
  const create = async (start = false) => {
    const body = text.trim(), t = title.trim() || titleOf(body);
    if (!selected || !t || busy) return;
    setBusy(true);
    try {
      if (dict.current) { // wait for ChatGPT's last words (up to 5 s)
        dict.current.stop();
        for (let i = 0; i < 50 && dict.current; i++) await new Promise(r => setTimeout(r, 100));
      }
      const full = textRef.current.trim();
      const fresh = tri && tri.project === selected && full === triedText.current; // the suggestion is for this text and project
      const taskTitle = (titleEdited && title.trim()) || (fresh && tri.title) || titleOf(full) || t;
      const res = await api<{ id: number }>('/api/projects/tasks', {
        project: selected, title: taskTitle, body: full && full !== taskTitle ? full : '',
        doneWhen: fresh ? tri.doneWhen || '' : '', repo: (fresh && tri.repo) || repoOf(selected),
      });
      try { localStorage.setItem('pj.project', selected); } catch { /* ignore */ }
      if (start) {
        try {
          const r = await startTaskRun(res.id, runRequest(launch));
          if (r.firstMessage && !r.firstMessage.sent) toast('The task was not sent: ' + (r.firstMessage.reason ?? '?'));
          toast('Added #' + res.id + ' to ' + selected + ', started in ' + launchLabel(launch));
          onClose();
          go('/agents/' + encodeURIComponent(r.address));
        } catch (e) { errToast('Added #' + res.id + ', but could not start: ')(e); onClose(); }
        return;
      }
      toast('Added #' + res.id + ' to ' + selected, getState().mode === 'projects' ? undefined : { action: { label: 'Open', run: () => switchMode('projects') } });
      onClose();
    } catch (e) {
      errToast('Add task: ')(e);
      setBusy(false);
    }
  };

  return <Dialog title="Dictate a task" onClose={onClose} closeOnBackdrop={false} wide className="ui-dlg qd" initialFocus=".qd-text">
    <div className="qd-rec">
      <button type="button" className={'qd-mic ' + state} aria-pressed={live} onClick={live ? stop : start}
        title={live ? 'Stop listening' : 'Dictate more'}>{state === 'starting' ? '…' : live ? '■' : '🗣'}</button>
      <span className="qd-st">{state === 'starting' ? 'Starting…' : state === 'live' ? 'Listening — speak' : state === 'error' ? 'Stopped (error)' : text ? 'Stopped — 🗣 to add more' : 'Tap 🗣 to speak'}</span>
      {live && <span className="qd-lvl" aria-hidden="true"><span style={{ width: Math.min(100, level * 250) + '%' }} /></span>}
    </div>
    <textarea className="qd-text" rows={5} value={text} placeholder="What you say shows here; you can edit it"
      onChange={e => { setText(e.target.value); base.current = e.target.value; }}
      onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void create(e.shiftKey); } }} />
    <div className={'qd-tri' + (triaging ? ' busy' : '')}>
      {triaging ? <span>✨ Sorting it out with {engines[engine]}…</span>
        : tri ? <span title={tri.reason}>✨ {tri.project || 'No project fits'}{tri.reason ? ' — ' + tri.reason : ''}</span>
        : <span className="qd-hint">✨ Press Sort it out to pick the project, harness and model from the text</span>}
      <select className="qd-engine" value={engine} disabled={triaging || busy} title="Which model sorts it out (DeepSeek costs are on Subscriptions)"
        onChange={e => { const v = e.target.value as Engine; setEngine(v); try { localStorage.setItem('qd.engine', v); } catch { /* ignore */ } }}>
        {(Object.keys(engines) as Engine[]).map(k => <option key={k} value={k}>{engines[k]}</option>)}
      </select>
      <button type="button" className="slink" disabled={triaging || !text.trim() || busy} onClick={() => void triage()}
        title="Pick the project, title, harness and model from the text again">{tri ? '↻ Again' : '✨ Sort it out'}</button>
    </div>
    <label className="qd-f">Project
      <select value={selected} onChange={e => { setProj(e.target.value); setProjEdited(true); try { localStorage.setItem('pj.project', e.target.value); } catch { /* ignore */ } }} disabled={!all || busy}>
        {!all && <option>Loading…</option>}
        {projects.map(p => <option key={p.name} value={p.name}>{p.name}{p.todo ? ' (' + p.todo + ' to do)' : ''}</option>)}
      </select>
    </label>
    <label className="qd-f">Task title
      <input type="text" value={title} placeholder="From the first sentence" onChange={e => { setTitle(e.target.value); setTitleEdited(true); }}
        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void create(e.shiftKey && (e.metaKey || e.ctrlKey)); } }} />
    </label>
    <div className="qd-btns">
      <span className="qd-hint">Kept in Dictations either way</span>
      <button type="button" onClick={onClose}>Cancel</button>
      <button type="button" disabled={busy || !ready} onClick={() => void create()}
        title="Create the task only (⌘Enter)">{busy ? 'Adding…' : 'Create task'}</button>
      <button type="button" className={'pj-run-toggle primary' + (runOpen ? ' on' : '')} aria-expanded={runOpen} disabled={busy}
        title={'Choose harness & model to create and start immediately (' + launchLabel(launch) + ')'}
        onClick={() => setRunOpen(r => !r)}>▶ Run</button>
    </div>
    {runOpen && (
      <div className="pj-add-run qd-run">
        <ProjectLaunchSettings value={launch} busy={busy}
          modelFor={h => localStorage.getItem('projects.model.' + h) || ''}
          onChange={next => { saveLaunch(next); setRunEdited(true); }} />
        <div className="pj-add-run-acts">
          <button type="button" className="primary" disabled={busy || !ready} onClick={() => void create(true)}
            title="Create the task and start the agent on it (⇧⌘Enter)">
            {busy ? 'Starting…' : '▶ Create & start in ' + harnesses[launch.harness] + (launch.harness === 'claude' && launch.chrome ? ' + Browser' : '')}
          </button>
          <button type="button" disabled={busy} onClick={() => setRunOpen(false)}>Cancel</button>
        </div>
      </div>
    )}
  </Dialog>;
}
