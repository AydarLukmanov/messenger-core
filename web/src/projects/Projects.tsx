import { ProjectLaunchSettings, harnesses, launchLabel, runRequest, useLaunchSettings } from './ProjectLaunchSettings';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DictateButton } from '../voice/DictateButton';
import { api, postForm } from '../core/api';
import { jumpTo } from '../activity/Activity';
import { applyEvent, bgOnly, follow, herdr, isAgent, machineOf, machines as listMachines, openAgentSession, programOf, startTaskRun, statusOf, whereOf } from '../agents/herdrClient';
import type { AgentStatus, HEvent, HMachine, HTerminal } from '../agents/herdrClient';
import { AgentChat, AgentStatusBar, noteSent } from '../agents/AgentChat';
import { MiniTerm } from '../agents/MiniTerm';
import { Dialog, IconButton, confirmDialog } from '../ui';
import { NewProject } from './NewProject';
import { useContactMention } from './MentionContacts';
import { NextButton, NextPanel } from './ProjectsNext';
import { isEditable } from '../phone/keyboard';
import { go } from '../core/router';
import { errToast, getState, setState, toast, useStore } from '../core/store';
import { setPref, usePrefs } from '../core/prefs';
import { openAttachTask, useFocusTask } from './AskAgent';
import { SHOT_ACCEPT, ShotStrip, addShots, clipboardShots, joinWithShots, uploadAgentShots } from './ScreenshotPicker';
import './projects.css';

// Projects: goals' projects and tasks from ~/projects/projects.db (projects.go; written via pm).
// Tasks can be quickly created here (POST /api/projects/tasks → pm add) and continued in a fresh
// coding agent terminal (herdr) in the task's repo, whose first message is the task brief (projects_task_brief.go).

type Link = { ref: string; note?: string; imageUrl?: string };
type Run = { id: number; harness: string; session?: string; cwd?: string; machine?: string; terminal?: string; model?: string; logPath?: string; created: string; updated: string };
type Task = { id: number; project: string; title: string; status: 'todo' | 'done' | 'dropped'; repo?: string; repoAbs?: string; body?: string; doneWhen?: string; left?: string; result?: string; created: string; updated: string; links?: Link[]; runs?: Run[] };
type Project = { name: string; about: string; todo: number; done: number; dropped: number };
type All = { home: string; missing?: boolean; projects: Project[]; tasks: Task[] };
type Filter = 'todo' | 'all';

// the root project above all others (life, week planning; its agents work in ~/projects, see its AGENTS.md): always first
const ROOT = 'life';
const NEW_PROJECT = '\u0000new';
// Per-project order and fold: one plain list, newest-created first whatever the status (rows don't jump while
// agents work or when a task is closed). Folded, a project shows its live and open tasks
// plus the N first others; the rest sit behind "Show N more".
const RECENT_TASKS = 5;
// Recent first: the newest-created N tasks of all projects, the rest behind "Show N more"
const FLAT_PAGE = 40;

function partitionTasks(tasks: Task[], isActive: (t: Task) => boolean, expanded: boolean): { shown: Task[]; hidden: number } {
  if (expanded) return { shown: tasks, hidden: 0 };
  let n = 0; // live/open tasks don't use up the N slots, so new to-dos stay in sight however many agents run
  const shown = tasks.filter(t => isActive(t) || n++ < RECENT_TASKS);
  const hidden = tasks.length - shown.length;
  // Don't replace a single task row with a "Show 1 more" button of the same height.
  if (hidden <= 1) return { shown: tasks, hidden: 0 };
  return { shown, hidden };
}
const firstLine = (s: string) => s.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#')) || '';
const toMs = (s?: string) => (s && new Date(s.replace(' ', 'T')).getTime()) || 0;
// newest-created first (pm ids grow with creation, so they break ties within a minute)
const newest = (a: Task, b: Task) => toMs(b.created) - toMs(a.created) || b.id - a.id;
const sinceLabel = (s: string, ms?: number) => {
  const t = ms || toMs(s);
  if (!t) return s;
  if (ms) s = new Date(ms).toLocaleDateString('sv');
  const d = (Date.now() - t) / 1000;
  return d < 3600 ? Math.max(1, Math.round(d / 60)) + 'm ago' : d < 86400 ? Math.round(d / 3600) + 'h ago' : d < 86400 * 14 ? Math.round(d / 86400) + 'd ago' : s.slice(0, 10);
};

/** msg:<network>/<chat id>/<message id> → where to jump. */
function msgRef(ref: string): { chatId: string; msgId: string } | null {
  if (!ref.startsWith('msg:')) return null;
  // chat ids have no '/', message ids (email Message-IDs) may
  const rest = ref.slice(4), a = rest.indexOf('/'), b = rest.indexOf('/', a + 1);
  if (a < 0 || b <= a) return null;
  return { chatId: rest.slice(a + 1, b), msgId: rest.slice(b + 1) };
}

export function Projects({ visible }: { visible: boolean }) {
  const search = useStore(s => s.search).trim().toLowerCase();
  // 🕘 Recent first (top bar): tasks of all projects in one list, most recently touched on top
  const recent = usePrefs().recentFirst;
  const [all, setAll] = useState<All | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [open, setOpen] = useState<number | null>(null);
  const [shut, setShut] = useState<Record<string, boolean>>({});
  const [showAll, setShowAll] = useState<Record<string, boolean>>({});
  const [flatAll, setFlatAll] = useState(false); // Recent first: past the first FLAT_PAGE tasks
  // "📌 #id" on a message / "Open task" (AskAgent.tsx): open that task here
  const focus = useFocusTask(s => s.id);
  useEffect(() => {
    if (focus == null || !all) return;
    const t = all.tasks.find(x => x.id === focus);
    useFocusTask.setState({ id: null });
    if (!t) return;
    if (t.status !== 'todo') setFilter('all');
    setShut(s => ({ ...s, [t.project]: false }));
    setFlatAll(true);
    setOpen(t.id);
    setTimeout(() => document.querySelector('[data-task="' + t.id + '"]')?.scrollIntoView({ block: 'center' }), 80);
  }, [focus, all]);

  // Quick-add state
  const [proj, setProj] = useState(() => {
    try { return localStorage.getItem('pj.project') || ''; } catch { return ''; }
  });
  const [title, setTitle] = useState('');
  const [more, setMore] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const [addLaunch, setAddLaunch] = useLaunchSettings();
  const [body, setBody] = useState('');
  const [doneWhen, setDoneWhen] = useState('');
  const [repo, setRepo] = useState('');
  const [shots, setShots] = useState<File[]>([]);
  const [drag, setDrag] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addReset, setAddReset] = useState(0); // incremented on submit to cancel active/draining dictation
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const shotInputRef = useRef<HTMLInputElement>(null);
  const titleMention = useContactMention(titleRef, title, setTitle); // @someone from any messenger (MentionContacts.tsx)
  const bodyMention = useContactMention(bodyRef, body, setBody);
  const lastField = useRef<'title' | 'body'>('title'); // where the @ button inserts

  const acceptShots = (list: File[]) => addShots(list, setShots);
  const onAddPaste = (e: React.ClipboardEvent) => {
    const files = clipboardShots(e);
    if (!files.length) return;
    e.preventDefault();
    acceptShots(files);
  };

  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (!title) return; // empty: one line; Safari would grow it to fit the wrapped placeholder
    if (el.scrollHeight) {
      el.style.height = el.scrollHeight + (el.offsetHeight - el.clientHeight) + 'px';
      if (document.activeElement !== el || el.selectionStart === el.value.length) el.scrollTop = el.scrollHeight;
    }
  }, [title, visible]);

  const [newProj, setNewProj] = useState(false);
  const [loadErr, setLoadErr] = useState('');
  const [loading, setLoading] = useState(false);
  // background refreshes fail quietly once something is shown; a manual reload or a first load says why
  const load = (manual = false) => {
    setLoading(true);
    return api<All>('/api/projects').then(a => { setAll(a); setLoadErr(''); }, e => {
      setLoadErr(e instanceof Error ? e.message : String(e));
      if (manual) errToast('Projects: ')(e);
    }).finally(() => setLoading(false));
  };
  const terms = useTerminals(visible);
  // task id → its live agent terminals (started for it: label task=<id>, or recorded as one of its runs)
  const liveByTask = useMemo(() => {
    const out = new Map<number, HTerminal[]>();
    if (!all) return out;
    const byRun = new Map<string, number>();
    const bySession = new Map<string, number>();
    for (const t of all.tasks) for (const r of t.runs ?? []) {
      if (r.terminal) byRun.set(r.machine && !r.terminal.includes('/') ? r.machine + '/' + r.terminal : r.terminal, t.id);
      if (r.session && !bySession.has(r.session)) bySession.set(r.session, t.id); // runs come newest first
    }
    for (const x of terms.values()) {
      if (x.state !== 'live') continue;
      const sess = x.labels?.['messenger.session'];
      const id = Number(x.labels?.task) || byRun.get(x.address) || (sess ? bySession.get(sess) : undefined);
      if (!id) continue;
      const l = out.get(id) ?? [];
      l.push(x); out.set(id, l);
    }
    for (const l of out.values()) l.sort((a, b) => RANK[statusOf(a)] - RANK[statusOf(b)] || b.created_ms - a.created_ms);
    return out;
  }, [all, terms]);
  // live agents on no task (a plain new terminal, an Ask agent that didn't record itself): shown under "Unsorted agents" to attach
  const unsorted = useMemo(() => {
    const onTask = new Set([...liveByTask.values()].flat().map(x => x.address));
    return [...terms.values()].filter(x => isAgent(x) && !onTask.has(x.address)).sort((a, b) => b.created_ms - a.created_ms);
  }, [terms, liveByTask]);
  // tasks an agent is busy on now (working or needs you): What next? doesn't propose them; a done/idle agent doesn't count
  const liveIds = useMemo(() => new Set([...liveByTask].filter(([, l]) => l.some(x => { const s = statusOf(x); return s === 'working' || s === 'blocked'; })).map(([id]) => id)), [liveByTask]);
  // task id → when it was last touched: the task itself (pm writes), its agent runs, or a live agent's latest status
  const touched = useMemo(() => {
    const out = new Map<number, number>();
    if (!all) return out;
    for (const t of all.tasks) {
      let m = toMs(t.updated);
      for (const r of t.runs ?? []) m = Math.max(m, toMs(r.updated));
      for (const x of liveByTask.get(t.id) ?? []) m = Math.max(m, x.status_ms || 0, x.created_ms || 0);
      out.set(t.id, m);
    }
    return out;
  }, [all, liveByTask]);
  useEffect(() => {
    if (!visible) return;
    load();
    const t = window.setInterval(load, 15000); // pm writes from agents show up without a reload
    const f = () => load();
    addEventListener('focus', f);
    return () => { clearInterval(t); removeEventListener('focus', f); };
  }, [visible]);

  // "n" focuses quick-add when Projects is visible and nothing editable is focused
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'n' && !isEditable(document.activeElement) && !getState().dialog) {
        if (!titleRef.current) return;
        e.preventDefault();
        titleRef.current.focus();
      }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [visible]);

  const groups = useMemo(() => {
    if (!all) return [];
    const match = (t: Task) => !search || [t.title, t.body, t.left, t.result, t.project, '#' + t.id].some(x => x?.toLowerCase().includes(search));
    return all.projects.map(p => {
      const tasks = all.tasks.filter(t => t.project === p.name && (filter === 'all' || t.status === 'todo') && match(t))
        .sort(newest);
      // the project's newest task orders the projects, so a just-created task is near the top
      const last = tasks.reduce((m, t) => Math.max(m, toMs(t.created)), 0);
      return { p, tasks, last };
    }).filter(g => g.tasks.length || (!search && (filter === 'all' || g.p.name === ROOT)))
      .sort((a, b) => Number(b.p.name === ROOT) - Number(a.p.name === ROOT) || (b.tasks.length ? 1 : 0) - (a.tasks.length ? 1 : 0) || b.last - a.last || a.p.name.localeCompare(b.p.name));
  }, [all, filter, search]); // eslint-disable-line react-hooks/exhaustive-deps
  const flat = useMemo(() => groups.flatMap(g => g.tasks).sort(newest), [groups]);

  // Keep selected project valid once projects load
  const selectedProj = useMemo(() => {
    if (!all?.projects.length) return '';
    if (proj && all.projects.some(p => p.name === proj)) return proj;
    return groups[0]?.p.name || all.projects[0].name;
  }, [all, proj, groups]);

  // If all tasks with a repo in the selected project share one repo, use it as the default
  const defaultRepo = useMemo(() => {
    if (!all || !selectedProj) return '';
    const repos = new Set(all.tasks.filter(t => t.project === selectedProj && t.repo).map(t => t.repo!));
    return repos.size === 1 ? [...repos][0] : '';
  }, [all, selectedProj]);

  const pickProject = (name: string) => {
    setProj(name);
    try { localStorage.setItem('pj.project', name); } catch { /* ignore */ }
  };

  const focusAddFor = (name: string) => {
    pickProject(name);
    titleRef.current?.focus();
    titleRef.current?.scrollIntoView({ block: 'nearest' });
  };

  const submitAdd = async (e?: React.FormEvent, startNow = false) => {
    e?.preventDefault();
    const t = title.trim();
    if (!selectedProj || !t || adding) return;
    setAdding(true);
    setAddReset(n => n + 1); // stop any active/draining dictation before clearing so old words can't write back
    try {
      let res: { id: number };
      if (shots.length > 0) {
        const form = new FormData();
        form.append('project', selectedProj);
        form.append('title', t);
        if (body.trim()) form.append('body', body.trim());
        if (doneWhen.trim()) form.append('doneWhen', doneWhen.trim());
        const r = repo.trim() || defaultRepo;
        if (r) form.append('repo', r);
        for (const f of shots) form.append('image', f, f.name || 'screenshot.png');
        res = await postForm<{ id: number }>('/api/projects/tasks', form);
      } else {
        res = await api<{ id: number }>('/api/projects/tasks', {
          project: selectedProj,
          title: t,
          body: body.trim(),
          doneWhen: doneWhen.trim(),
          repo: repo.trim() || defaultRepo,
        });
      }
      setTitle('');
      setBody('');
      setDoneWhen('');
      setRepo('');
      setShots([]);
      setMore(false);
      setRunOpen(false);
      setAddReset(n => n + 1);
      setShut(s => (s[selectedProj] ? { ...s, [selectedProj]: false } : s));
      if (startNow) {
        try {
          const r = await startTaskRun(res.id, runRequest(addLaunch));
          if (r.firstMessage && !r.firstMessage.sent) toast('Added #' + res.id + ', but the task was not sent: ' + (r.firstMessage.reason ?? '?'));
          setOpen(res.id);
        } catch (err) {
          errToast('Added #' + res.id + ', but could not start: ')(err);
          setOpen(res.id);
        }
        await load();
      } else {
        toast('Added #' + res.id);
        await load();
        titleRef.current?.focus();
      }
    } catch (err) {
      errToast('Add task: ')(err);
    } finally {
      setAdding(false);
    }
  };

  const idle = all ? all.projects.filter(p => !groups.some(g => g.p.name === p.name)) : [];
  const leftCount = all ? all.tasks.filter(t => t.status === 'todo' && t.left).length : 0;
  const todoCount = all ? all.tasks.filter(t => t.status === 'todo' && !t.left).length : 0;

  return (
    <>
      <div id="head">
        <span>Projects</span>
        <div className="seg">
          {([['all', 'All', 'All tasks, including done and dropped'], ['todo', 'To do', 'Open tasks']] as [Filter, string, string][]).map(([v, l, t]) =>
            <button key={v} type="button" title={t} aria-pressed={v === filter} className={v === filter ? 'on' : ''} onClick={() => setFilter(v)}>{l}</button>)}
        </div>
        <button type="button" className={'pj-recent' + (recent ? ' on' : '')} aria-pressed={recent}
          title={recent ? 'Recent first: all tasks in one list, newest-created on top (click to group by project; also 🕘 in the top bar)' : 'Recent first: tasks of all projects in one list, newest on top (also 🕘 in the top bar)'}
          onClick={() => setPref('recentFirst', !recent)}>🕘 Recent</button>
        {todoCount > 0 && <span className="sub" title="Open tasks no chat has started yet">{todoCount} to do</span>}
        {leftCount > 0 && <span className="sub" title="Tasks a chat started and left a note for the next one">{leftCount} in progress</span>}
        <span className="grow" />
        <button type="button" className="pj-newproj-btn" title="New project (or let an agent set one up)" aria-expanded={newProj} onClick={() => setNewProj(v => !v)}>＋ Project</button>
        <NextButton visible={visible} liveIds={liveIds} />
        <IconButton label="Reload" className={'pj-refresh' + (loading ? ' spin' : '')} onClick={() => void load(true)}>↻</IconButton>
      </div>
      <div id="projects">
        <NextPanel visible={visible} liveIds={liveIds} onChanged={() => load(true)} />
        {!all ? (loadErr
          ? <div className="pj-state" role="alert">
            <b>Couldn’t load projects</b>
            <span>{loadErr}</span>
            <button type="button" onClick={() => void load(true)} disabled={loading}>{loading ? 'Retrying…' : 'Try again'}</button>
          </div>
          : <div className="pj-skel" role="status" aria-label="Loading projects">
            {[5, 3].map((n, g) => <div key={g} className="pj-skel-g"><i className="pj-skel-h" />{Array.from({ length: n }, (_, k) => <i key={k} style={{ width: 40 + ((k * 37 + g * 13) % 45) + '%' }} />)}</div>)}
          </div>)
          : all.missing ? <div className="pj-state" role="status"><b>No projects yet</b><span>The projects database ({all.home}/projects.db) doesn’t exist yet. Agents create it with the <code>pm</code> command.</span></div>
            : (
              <>
                {(newProj || !all.projects.length) && (
                  <NewProject existing={all.projects.map(p => p.name)} onCancel={() => setNewProj(false)}
                    onDone={(name, taskId) => {
                      setNewProj(false);
                      if (taskId) setOpen(taskId); else pickProject(name);
                      void load(true).then(() => { if (!taskId) titleRef.current?.focus(); });
                    }} />
                )}
                {all.projects.length > 0 && (
                  <form className={'pj-add' + (drag ? ' drag' : '')} onSubmit={e => void submitAdd(e, false)}
                    onPaste={onAddPaste}
                    onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true); } }}
                    onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false); }}
                    onDrop={e => {
                      setDrag(false);
                      const fs = [...e.dataTransfer.files];
                      if (fs.length) { e.preventDefault(); acceptShots(fs); }
                    }}
                    onKeyDown={e => {
                      if (e.key === 'Escape') { setMore(false); setRunOpen(false); (document.activeElement as HTMLElement | null)?.blur(); }
                    }}>
                    <div className="pj-add-row mc-wrap">
                      {titleMention.popup}
                      <select aria-label="Project" value={selectedProj} onChange={e => { if (e.target.value === NEW_PROJECT) setNewProj(true); else pickProject(e.target.value); }} disabled={adding}>
                        {all.projects.map(p => <option key={p.name} value={p.name}>{p.name}</option>)}
                        <option value={NEW_PROJECT}>＋ New project…</option>
                      </select>
                      <textarea ref={titleRef} rows={1} className="pj-title" placeholder={'New task in ' + selectedProj + '…'} title="New task (n focuses this · paste or drop a screenshot · Enter adds · ⇧⌘Enter adds & starts)" aria-label="New task title" value={title}
                        onChange={e => setTitle(e.target.value)}
                        onFocus={() => { lastField.current = 'title'; }} onSelect={titleMention.update}
                        onKeyDown={e => {
                          if (titleMention.onKeyDown(e)) return;
                          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submitAdd(undefined, true); return; }
                          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submitAdd(undefined, false); }
                        }}
                        disabled={adding} enterKeyHint="done" />
                      <DictateButton value={title} onText={setTitle} field={titleRef} source="projects" disabled={adding} resetKey={addReset} />
                      <input ref={shotInputRef} type="file" accept={SHOT_ACCEPT} multiple style={{ display: 'none' }}
                        onChange={e => { const fs = [...(e.target.files || [])]; e.target.value = ''; if (fs.length) acceptShots(fs); }} />
                      <button type="button" className="pj-attach" disabled={adding} title="Attach screenshot (or paste / drop)" aria-label="Attach screenshot"
                        onClick={() => shotInputRef.current?.click()}>📎</button>
                      <button type="button" className="pj-attach" disabled={adding} title="Mention someone from your messengers (or type @ in the title or notes)" aria-label="Mention someone"
                        onMouseDown={e => e.preventDefault()}
                        onClick={() => (lastField.current === 'body' && more ? bodyMention : titleMention).openPicker()}>@</button>
                      <button type="button" className={'pj-more' + (more ? ' on' : '')} title="Add notes, done-when, or repo" aria-label="More fields" aria-expanded={more}
                        onClick={() => setMore(m => !m)}>⋯</button>
                      <button type="submit" disabled={adding || !title.trim()} title="Add task to list (Enter)">{adding ? '…' : 'Add'}</button>
                      <button type="button" className={'pj-run-toggle primary' + (runOpen ? ' on' : '')} aria-expanded={runOpen} disabled={adding}
                        title={'Choose harness & model to create and start immediately (' + harnesses[addLaunch.harness] + ')'}
                        onClick={() => setRunOpen(r => !r)}>▶ Run</button>
                    </div>
                    <ShotStrip files={shots} hint="linked to task for the agent" onRemove={i => setShots(fs => fs.filter((_, j) => j !== i))} onClear={() => setShots([])} />
                    {more && (
                      <div className="pj-add-more">
                        <div className="pj-dict-row mc-wrap">
                        {bodyMention.popup}
                        <textarea ref={bodyRef} rows={2} placeholder="Notes / details (optional, ⌘↵ to add)" value={body}
                          onChange={e => setBody(e.target.value)} disabled={adding}
                          onFocus={() => { lastField.current = 'body'; }} onSelect={bodyMention.update}
                          onKeyDown={e => { if (bodyMention.onKeyDown(e)) return; if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void submitAdd(undefined, e.shiftKey); } }} />
                        <DictateButton value={body} onText={setBody} field={bodyRef} source="projects" disabled={adding} resetKey={addReset} />
                        </div>
                        <div className="pj-add-fields">
                          <input type="text" placeholder="Done when… (optional)" value={doneWhen} onChange={e => setDoneWhen(e.target.value)} disabled={adding} />
                          <input type="text" placeholder={defaultRepo ? 'Repo (default: ' + defaultRepo + ')' : 'Repo path, e.g. ~/apps/… (optional)'} value={repo} onChange={e => setRepo(e.target.value)} disabled={adding} />
                        </div>
                      </div>
                    )}
                    {runOpen && (
                      <div className="pj-add-run">
                        <ProjectLaunchSettings value={addLaunch} busy={adding}
                          modelFor={h => localStorage.getItem('projects.model.' + h) || ''} onChange={setAddLaunch} />
                        <div className="pj-add-run-acts">
                          <button type="button" className="primary" disabled={adding || !title.trim()} onClick={() => void submitAdd(undefined, true)}>
                            {adding ? 'Starting…' : '▶ Add & start in ' + harnesses[addLaunch.harness] + (addLaunch.harness === 'claude' && addLaunch.chrome ? ' + Browser' : '')}
                          </button>
                          <button type="button" disabled={adding} onClick={() => setRunOpen(false)}>Cancel</button>
                        </div>
                      </div>
                    )}
                  </form>
                )}
                {all && !search && unsorted.length > 0 && <UnsortedAgents ts={unsorted} />}
                {recent && flat.length > 0 && (
                  <section className="pj pj-flat" aria-label="All tasks, newest first">
                    {flat.slice(0, flatAll || search ? undefined : FLAT_PAGE).map(t => <TaskRow key={t.id} t={t} showProject live={liveByTask.get(t.id)} touched={touched.get(t.id)} visible={visible} open={open === t.id} toggle={() => setOpen(open === t.id ? null : t.id)} onChanged={() => load(true)} />)}
                    {!search && flat.length > FLAT_PAGE && (
                      <div className="pj-more-wrap">
                        <button type="button" className="pj-show-more" aria-expanded={flatAll} onClick={() => setFlatAll(v => !v)}>
                          {flatAll ? '▴ Show less' : `▾ Show ${flat.length - FLAT_PAGE} more`}
                        </button>
                      </div>
                    )}
                  </section>
                )}
                {!recent && groups.map(({ p, tasks }) => {
                  const isActive = (t: Task) =>
                    open === t.id ||
                    (liveByTask.get(t.id)?.length ?? 0) > 0;
                  const expanded = Boolean(search) || Boolean(showAll[p.name]);
                  const { shown, hidden } = partitionTasks(tasks, isActive, expanded);
                  const canFold = !search && partitionTasks(tasks, isActive, false).hidden > 0;
                  return (
                    <section key={p.name} className={'pj' + (p.name === ROOT ? ' pj-root' : '')}>
                      <h3 className="pj-h" onClick={() => setShut(s => ({ ...s, [p.name]: !s[p.name] }))} title={p.about}
                        role="button" tabIndex={0} aria-expanded={!shut[p.name]}
                        onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); setShut(s => ({ ...s, [p.name]: !s[p.name] })); } }}>
                        <span className={'pj-tw' + (shut[p.name] ? ' shut' : '')} aria-hidden>▾</span>
                        <span className="pj-n">{p.name}</span>
                        <span className="pj-c">{p.todo} to do{p.done ? ' · ' + p.done + ' done' : ''}</span>
                        <LiveCount ts={tasks.flatMap(t => liveByTask.get(t.id) ?? [])} />
                        <span className="pj-a">{firstLine(p.about)}</span>
                        <button type="button" className="pj-plus" title={'New task in ' + p.name} aria-label={'New task in ' + p.name}
                          onClick={e => { e.stopPropagation(); focusAddFor(p.name); }}>+</button>
                      </h3>
                      {!shut[p.name] && shown.map(t => <TaskRow key={t.id} t={t} live={liveByTask.get(t.id)} touched={touched.get(t.id)} visible={visible} open={open === t.id} toggle={() => setOpen(open === t.id ? null : t.id)} onChanged={() => load(true)} />)}
                      {!shut[p.name] && canFold && (
                        <div className="pj-more-wrap">
                          <button type="button" className="pj-show-more" aria-expanded={Boolean(showAll[p.name])}
                            onClick={() => setShowAll(s => ({ ...s, [p.name]: !s[p.name] }))}>
                            {showAll[p.name] ? '▴ Show less' : `▾ Show ${hidden} more`}
                          </button>
                        </div>
                      )}
                      {!shut[p.name] && !tasks.length && <div className="pj-none">No tasks</div>}
                    </section>
                  );
                })}
                {!(recent ? flat.length : groups.length) && <div className="pj-state" role="status">{search
                  ? <><b>No task matches “{search}”</b><span>Search looks in titles, notes and task numbers{filter === 'todo' ? '; done tasks are under All' : ''}.</span></>
                  : <><b>All clear</b><span>No open tasks. Add one above, or ask “What next?”.</span></>}</div>}
                {idle.length > 0 && !search && (
                  <div className="pj-idle" title="Projects with no open tasks — click to add a task">
                    No open tasks: {idle.map(p => <button key={p.name} type="button" title={(firstLine(p.about) ? firstLine(p.about) + ' — ' : '') + 'click to add a task'} onClick={() => focusAddFor(p.name)}>{p.name}</button>)}
                  </div>
                )}
              </>
            )}
      </div>
    </>
  );
}

/** ↑/↓ (or j/k) move between task rows; Home/End jump to the first/last. */
function moveRow(from: HTMLElement, key: string) {
  const rows = [...document.querySelectorAll<HTMLElement>('#projects .pt-row')];
  const i = rows.indexOf(from);
  const j = key === 'Home' ? 0 : key === 'End' ? rows.length - 1 : i + (key === 'ArrowDown' || key === 'j' ? 1 : -1);
  const to = rows[Math.max(0, Math.min(rows.length - 1, j))];
  if (to && to !== from) { to.focus(); to.scrollIntoView({ block: 'nearest' }); }
}

function TaskRow({ t, live, touched, visible, open, toggle, onChanged, showProject }: { t: Task; live?: HTerminal[]; touched?: number; visible: boolean; open: boolean; toggle: () => void; onChanged: () => Promise<void>; showProject?: boolean }) {
  const st = live?.length ? statusOf(live[0]) : null;
  const rowRef = useRef<HTMLDivElement>(null);
  const liveBoxRef = useRef<HTMLDivElement>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [editTask, setEditTask] = useState<Task | null>(null);
  const [livePick, setLivePick] = useState('');
  const [completing, setCompleting] = useState(false);
  // the task's own text (description, notes, links, result) is folded under Details once an agent has worked on it,
  // so opening a task shows the agent first; a task no agent has touched shows it open (there is nothing else)
  const agentish = Boolean(live?.length || t.runs?.length);
  const [details, setDetails] = useState(!agentish);
  useEffect(() => { if (open) setDetails(!agentish); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const detailBits = [t.body || t.doneWhen ? 'description' : '', t.left ? 'left off' : '', t.links?.length ? t.links.length + ' link' + (t.links.length > 1 ? 's' : '') : '', t.result ? 'result' : '', t.repo ? 'repo' : ''].filter(Boolean);
  const markDone = async () => {
    setCompleting(true);
    try {
      await api('/api/projects/tasks/' + t.id + '/done', {});
      toast('Marked #' + t.id + ' as done');
      await onChanged();
    } catch (err) {
      errToast('Mark done: ')(err);
    } finally {
      setCompleting(false);
    }
  };
  const discard = async () => {
    const ok = await confirmDialog({
      title: 'Discard task #' + t.id + '?',
      body: '“' + t.title + '” will be kept as dropped (under All), so it isn’t proposed again.',
      ok: 'Discard', danger: true,
    });
    if (!ok) return;
    setCompleting(true);
    try {
      await api('/api/projects/tasks/' + t.id + '/drop', {});
      toast('Discarded #' + t.id);
      await onChanged();
    } catch (err) {
      errToast('Discard: ')(err);
    } finally {
      setCompleting(false);
    }
  };
  const openHandoff = () => {
    setHandoffOpen(true);
  };
  const onStarted = (addr: string) => {
    setHandoffOpen(false);
    if (addr) setLivePick(addr);
    onChanged();
    setTimeout(() => liveBoxRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 120);
  };
  // only the time to show: on phones it stays on the title line instead of taking a line of its own
  const lite = !st && !(t.left && t.status === 'todo') && t.status === 'todo' && !t.links?.length && !t.runs?.length;
  return (
    <div data-task={t.id} className={'pt ' + t.status + (open ? ' open' : '')}
      onKeyDown={e => {
        // Esc anywhere in an open task (outside a field with text) folds it and returns focus to its row
        if (e.key !== 'Escape' || !open || e.defaultPrevented) return;
        const el = e.target as HTMLElement;
        if (isEditable(el) && (el as HTMLInputElement).value) return;
        e.preventDefault(); e.stopPropagation(); toggle(); rowRef.current?.focus();
      }}>
      <div ref={rowRef} className={'pt-row' + (lite ? ' lite' : '')} role="button" tabIndex={0} aria-expanded={open} onClick={toggle}
        title="Enter opens · ↑↓ move · Esc closes"
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); return; }
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          if (['ArrowDown', 'ArrowUp', 'j', 'k', 'Home', 'End'].includes(e.key)) { e.preventDefault(); moveRow(e.currentTarget, e.key); }
        }}>
        <span className="pt-id">#{t.id}</span>
        {showProject && <span className="pt-proj" title={'Project ' + t.project}>{t.project}</span>}
        <span className="pt-t" title={t.title}>{t.title}</span>
        <span className="pt-meta-r">
        {st && <span className={'pt-live ' + st} title={(live!.length > 1 ? live!.length + ' agents on it; ' : 'An agent is on it: ') + (live![0].status?.msg || STATUS_LABEL[st] || '') + ' — tap to watch it here'}><i />{ROW_LABEL[st] || 'Agent live'}{live!.length > 1 ? ' ×' + live!.length : ''}{machineOf(live![0].address) ? ' · ' + machineOf(live![0].address) : ''}</span>}
        {t.left && t.status === 'todo' && <span className="pt-b left" title="A chat started it and left a note">in progress</span>}
        {!t.left && t.status === 'todo' && <span className="pt-b todo" title="Open, not started yet">to do</span>}
        {t.status !== 'todo' && <span className={'pt-b ' + t.status}>{t.status}</span>}
        {(t.links?.length || 0) > 0 && <span className="pt-n" title="Linked messages / files">{t.links!.length} link{t.links!.length > 1 ? 's' : ''}</span>}
        {(t.runs?.length || 0) > 0 && <span className="pt-n" title="Agent chats that worked on it">{t.runs!.length} run{t.runs!.length > 1 ? 's' : ''}</span>}
        <span className="pt-u" title={'last activity ' + (touched ? new Date(touched).toLocaleString('sv') : t.updated) + ' · updated ' + t.updated + ' · created ' + t.created}>{sinceLabel(t.updated, touched)}</span>
        </span>
      </div>
      {open && (
        <div className="pt-d">
          <div className="pt-top">
            {detailBits.length > 0 && (
              <button type="button" className="pt-more" aria-expanded={details} onClick={() => setDetails(v => !v)}
                title={(details ? 'Hide' : 'Show') + ' the task’s description, notes, links and result'}>
                <span className={'pj-tw' + (details ? '' : ' shut')} aria-hidden>▾</span> Details <span className="pt-more-m">{detailBits.join(' · ')}</span>
              </button>
            )}
            {t.status === 'todo' && <span className="pt-close">
              <button type="button" className="pt-handoff-open" disabled={completing} onClick={() => setEditTask(t)}>
                Edit task
              </button>
              <button type="button" className="pt-handoff-open" disabled={completing} onClick={markDone}>
                {completing ? 'Saving…' : 'Mark done'}
              </button>
              <button type="button" className="pt-handoff-open pt-discard" disabled={completing} onClick={discard} title="Changed your mind: drop the task without doing it">
                Discard
              </button>
            </span>}
          </div>
          {details && (
            <div className="pt-details">
              {t.body && <p className="pt-body">{t.body}</p>}
              {t.doneWhen && <p><b>Done when:</b> {t.doneWhen}</p>}
              {t.repo && <p className="pt-meta">Repo: <code>{t.repo}</code></p>}
              {t.left && <div className="pt-sec pt-left"><h4>Left off</h4><pre>{t.left}</pre></div>}
              {t.links && t.links.length > 0 && (
                <div className="pt-sec"><h4>Links</h4>
                  {t.links.map(l => {
                    const m = msgRef(l.ref);
                    return <div key={l.ref} className="pt-link">
                      {m ? <button type="button" className="slink" onClick={() => jumpTo({ chatId: m.chatId, msgId: m.msgId }, { label: 'Back to projects', fn: () => setState({ mode: 'projects' }) })}>💬 {l.note || l.ref}</button>
                        : l.imageUrl ? <div className="pt-link-img">
                            <img className="pt-link-thumb" src={l.imageUrl} alt={l.note || 'Screenshot'} title="Click to view full size" onClick={() => setState({ viewer: l.imageUrl! })} />
                            <span>{l.note || 'screenshot'}</span>
                          </div>
                        : /^https?:/.test(l.ref) ? <a href={l.ref} target="_blank" rel="noreferrer">{l.note || l.ref}</a>
                          : <span><code>{l.ref}</code>{l.note ? ' — ' + l.note : ''}</span>}
                    </div>;
                  })}
                </div>
              )}
              {t.result && <div className="pt-sec"><h4>Result</h4><pre>{t.result}</pre></div>}
            </div>
          )}
          {live && live.length > 0 && <TaskLive ts={live} visible={visible} pick={livePick} onPick={setLivePick} boxRef={liveBoxRef} onHandoff={openHandoff} />}
          {t.runs && t.runs.length > 0 && <TaskRuns t={t} live={live} visible={visible} onChanged={onChanged} onHandoff={openHandoff} />}
          {t.status === 'todo' && (
            <div className="pt-launch-wrap">
              {agentish ? (
                <button type="button" className="pt-handoff-open" onClick={openHandoff}>
                  <span aria-hidden>↪</span> Hand off to another agent…
                </button>
              ) : (
                <TaskLaunch t={t} live={live} onStarted={onStarted} />
              )}
            </div>
          )}
          {handoffOpen && (
            <Dialog title={'↪ Hand off #' + t.id} onClose={() => setHandoffOpen(false)} className="ui-dlg pt-handoff-dlg" wide>
              <TaskLaunch t={t} live={live} inModal onCancel={() => setHandoffOpen(false)} onStarted={onStarted} />
            </Dialog>
          )}
          {editTask && <TaskEdit t={editTask} onClose={() => setEditTask(null)} onSaved={async () => {
            await onChanged();
            setDetails(true);
            setEditTask(null);
          }} />}
        </div>
      )}
    </div>
  );
}

function TaskEdit({ t, onClose, onSaved }: { t: Task; onClose: () => void; onSaved: () => Promise<void> }) {
  const originalBody = t.body ?? '';
  const [title, setTitle] = useState(t.title);
  const [body, setBody] = useState(originalBody);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const changed = title !== t.title || body !== originalBody;

  const save = async () => {
    if (saving || !title.trim() || !changed) return;
    setSaving(true);
    setError('');
    try {
      await api('/api/projects/tasks/' + t.id + '/edit', {
        title: title !== t.title ? title : undefined,
        body: body !== originalBody ? body : undefined,
      });
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  return (
    <Dialog title={'Edit task #' + t.id} onClose={() => { if (!saving) onClose(); }} closeOnBackdrop={false} wide>
      <form className="pt-act pt-act-modal" onSubmit={e => { e.preventDefault(); void save(); }}>
        <label className="pt-message">Title
          <textarea rows={2} value={title} onChange={e => setTitle(e.target.value)} required disabled={saving} />
        </label>
        <label className="pt-message">Description
          <textarea rows={6} value={body} onChange={e => setBody(e.target.value)} disabled={saving} data-autofocus />
        </label>
        {error && <div role="alert">{error}</div>}
        <div className="pt-act-foot">
          <button type="submit" className="primary" disabled={saving || !title.trim() || !changed}>{saving ? 'Saving…' : 'Save changes'}</button>
          <button type="button" disabled={saving} onClick={onClose}>Cancel</button>
        </div>
      </form>
    </Dialog>
  );
}

const harnessName: Record<string, string> = { 'claude-code': 'Claude Code', claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', agy: 'Antigravity' };
const harnessLabel = (h?: string) => (h && harnessName[h]) || h || 'Agent';
const tildePath = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

const runAddr = (r: Run) => (r.machine && r.terminal && !r.terminal.includes('/') ? r.machine + '/' + r.terminal : r.terminal || '');

/** Deduplicate runs newest-first by harness+session (matching buildTaskHandoff on the server). */
function dedupRuns(runs?: Run[]): Run[] {
  if (!runs?.length) return [];
  const seen = new Set<string>();
  return [...runs]
    .sort((x, y) => toMs(y.updated) - toMs(x.updated) || y.id - x.id)
    .filter(r => {
      const k = r.session ? r.harness + '/' + r.session : 'run' + r.id;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

/** The agent chats that worked on a task (pm run), other than the live ones shown above: each one's conversation,
 *  read right here from its log, and resumable in place (it then shows above as live). One entry per session. */
function TaskRuns({ t, live, visible, onChanged, onHandoff }: { t: Task; live?: HTerminal[]; visible: boolean; onChanged: () => void; onHandoff?: () => void }) {
  const liveAddr = new Set((live ?? []).map(x => x.address));
  const liveSess = new Set((live ?? []).map(x => x.labels?.['messenger.session']).filter(Boolean));
  const isLive = (r: Run) => (!!r.terminal && liveAddr.has(runAddr(r))) || (!!r.session && liveSess.has(r.session));
  // newest first; a session resumed several times is one chat (its latest run)
  const runs = dedupRuns(t.runs).filter(r => !isLive(r));
  // nothing live on the task: its latest chat is open, so the task shows where things stand
  const [openId, setOpenId] = useState<number | null>(() => (live?.length ? null : runs.find(r => r.session && !r.machine)?.id ?? null));
  if (!runs.length) return null;
  return (
    <div className="pt-sec"><h4>{live?.length ? 'Earlier agent chats' : 'Agent chats'}</h4>
      {runs.map(r => {
        const on = openId === r.id;
        return (
          <div key={r.id} className={'pt-run' + (on ? ' on' : '')}>
            <button type="button" className="pt-run-h" aria-expanded={on} onClick={() => setOpenId(on ? null : r.id)}
              title={(on ? 'Hide' : 'Show') + ' this chat' + (r.session ? ' · session ' + r.session : '')}>
              <span className={'pj-tw' + (on ? '' : ' shut')} aria-hidden>▾</span>
              <span className="pt-run-n">💬 {harnessLabel(r.harness)}{r.model ? ' · ' + r.model : ''}</span>
              <span className="pt-run-m" title={'started ' + r.created + ' · last ' + r.updated}>{sinceLabel(r.updated)}</span>
              {r.cwd && <span className="pt-run-m pt-run-cwd"><code>{tildePath(r.cwd)}</code></span>}
              {r.machine && <span className="pt-run-m">on {r.machine}</span>}
              {!r.session && <span className="pt-run-m">(no session id)</span>}
            </button>
            {on && <PastRun t={t} r={r} visible={visible} onChanged={onChanged} onHandoff={onHandoff} />}
          </div>
        );
      })}
    </div>
  );
}

/** Wait (up to ~45 s) until a just-resumed agent is ready for a message. */
async function untilReady(address: string) {
  for (let i = 0; i < 45; i++) {
    await new Promise(res => setTimeout(res, 1000));
    const x = await herdr<HTerminal>('terminal.get', { terminal: address }).catch(() => null);
    if (x && x.state !== 'live') throw new Error('the agent stopped');
    const s = x ? statusOf(x) : 'unknown';
    if (s === 'idle' || s === 'done' || s === 'blocked') return;
  }
}

/** A past agent chat of the task: its conversation (read from its log, so it works with the agent stopped), and
 *  Resume / a message box that resumes it here and sends the message. The resumed agent then shows above as live. */
function PastRun({ t, r, visible, onChanged, onHandoff }: { t: Task; r: Run; visible: boolean; onChanged: () => void; onHandoff?: () => void }) {
  const fake = useMemo<HTerminal | null>(() => (r.session && !r.machine ? {
    address: 'session:' + r.harness + '/' + r.session + (r.cwd?.startsWith('/') ? r.cwd : ''),
    argv: [], cwd: r.cwd ?? '', cols: 0, rows: 0, state: 'finished', labels: {}, created_ms: 0,
  } : null), [r.harness, r.session, r.cwd, r.machine]);
  const [line, setLine] = useState('');
  const [shots, setShots] = useState<File[]>([]);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState('');
  const [chrome, setChrome] = useState(() => localStorage.getItem('projects.chrome') === '1');
  const [sendReset, setSendReset] = useState(0);
  const lineRef = useRef<HTMLTextAreaElement>(null);
  const shotInputRef = useRef<HTMLInputElement>(null);
  const acceptShots = (list: File[]) => addShots(list, setShots);
  const resume = async (text?: string, files?: File[]) => {
    if (busy) return;
    if (!r.session) { if (r.terminal) go('/agents/' + encodeURIComponent(runAddr(r))); return; }
    const hasMsg = Boolean(text || files?.length);
    setBusy(hasMsg ? 'Resuming, then sending…' : 'Resuming…');
    if (hasMsg) setSendReset(n => n + 1);
    try {
      const paths = files?.length ? await uploadAgentShots(files) : [];
      const payload = joinWithShots(text || '', paths);
      const res = await openAgentSession({ agent: r.harness, sessionId: r.session, cwd: r.cwd, machine: r.machine, terminal: r.terminal, lastTs: toMs(r.updated) || undefined, where: t.project + ' #' + t.id, task: t.id, chrome: r.harness === 'claude-code' && chrome });
      onChanged();
      if (payload) {
        if (!res.existing) await untilReady(res.address);
        await herdr('terminal.send', { terminal: res.address, text: payload });
        setLine('');
        setShots([]);
        setSendReset(n => n + 1);
      }
      toast(res.existing ? 'It is running: shown above' : 'Resumed' + (r.harness === 'claude-code' && chrome ? ' with browser' : '') + ': shown above' + (res.ttlSec ? ' (stops after ' + Math.round(res.ttlSec / 60) + 'm idle)' : ''));
    } catch (e) { errToast('Resume: ')(e); }
    setBusy('');
  };
  return (
    <div className="pt-livebox pt-past">
      <div className="pt-livebar">
        <span className="pt-live"><i />Stopped</span>
        <span className="pt-livep">the chat as it was; resuming continues it here</span>
        <span className="grow" />
        {onHandoff && (
          <button type="button" className="pt-handoff-btn" onClick={onHandoff}
            title="Hand off this task to another agent with this run's log">
            <span aria-hidden>↪</span><span className="pt-hb-lbl"> Hand off</span>
          </button>
        )}
        {r.harness === 'claude-code' && r.session && (
          <label className="pt-chrome-chk" title="Resume Claude Code with browser access (--chrome)">
            <input type="checkbox" checked={chrome} disabled={!!busy} onChange={e => setChrome(e.target.checked)} />
            <span>Browser</span>
          </label>
        )}
        <button type="button" className="primary pt-resume" disabled={!!busy} onClick={() => void resume()}
          title="Start this chat again in a terminal (same conversation); it shows above, live">{busy || (r.harness === 'claude-code' && chrome ? '▶ Resume + Browser' : '▶ Resume')}</button>
      </div>
      {fake
        ? <div className="pt-livechat"><AgentChat t={fake} visible={visible} onKeys={() => {}} /></div>
        : <div className="pt-pastnone">{r.machine ? 'This chat ran on ' + r.machine + ': its log can’t be read from here. Resume shows it live.' : 'The session id of this run was never recorded, so its chat can’t be shown.'}</div>}
      {r.session && (
        <div className={'pt-livesend-wrap' + (drag ? ' drag' : '')}
          onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true); } }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false); }}
          onDrop={e => { setDrag(false); const fs = [...e.dataTransfer.files]; if (fs.length) { e.preventDefault(); acceptShots(fs); } }}>
          <ShotStrip files={shots} onRemove={i => setShots(fs => fs.filter((_, j) => j !== i))} onClear={() => setShots([])} />
          <form className="pt-livesend" onSubmit={e => { e.preventDefault(); if (line.trim() || shots.length) void resume(line.trim(), shots); }}
            onPaste={e => { const fs = clipboardShots(e); if (fs.length) { e.preventDefault(); acceptShots(fs); } }}>
            <textarea ref={lineRef} rows={1} value={line} disabled={!!busy} placeholder="Message (resumes it · paste or drop screenshot) — ⌘↵"
              onChange={e => setLine(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
            <input ref={shotInputRef} type="file" accept={SHOT_ACCEPT} multiple style={{ display: 'none' }}
              onChange={e => { const fs = [...(e.target.files || [])]; e.target.value = ''; if (fs.length) acceptShots(fs); }} />
            <button type="button" className="pj-attach" disabled={!!busy} title="Attach screenshot (or paste / drop)" aria-label="Attach screenshot"
              onClick={() => shotInputRef.current?.click()}>📎</button>
            <DictateButton value={line} onText={setLine} field={lineRef} source="projects" disabled={!!busy} resetKey={sendReset} />
            <button type="submit" className="primary" disabled={!!busy || (!line.trim() && !shots.length)}>Send</button>
          </form>
        </div>
      )}
    </div>
  );
}

function TaskLaunch({ t, live, inModal = false, onCancel, onStarted }: { t: Task; live?: HTerminal[]; inModal?: boolean; onCancel?: () => void; onStarted: (addr: string) => void }) {
  const [launch, setLaunch] = useLaunchSettings();
  const [machine, setMachine] = useMachineFor(t.project);
  const [message, setMessage] = useState('');
  const recentRuns = useMemo(() => dedupRuns(t.runs).slice(0, 5), [t.runs]);
  const hasPrior = recentRuns.length > 0 || (live?.length ?? 0) > 0;
  const priorLogs = useMemo(() => recentRuns.filter(r => r.logPath).length, [recentRuns]);
  const [handoff, setHandoff] = useState(inModal || hasPrior);
  const [handoffNote, setHandoffNote] = useState('');
  const [showMsg, setShowMsg] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [launchReset, setLaunchReset] = useState(0);
  const [busy, setBusy] = useState(false);
  const msgRef = useRef<HTMLTextAreaElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  const isHandoff = handoff;
  const liveAgent = live?.[0];
  const fromLabel = liveAgent
    ? harnessLabel(programOf(liveAgent)) + (live!.length > 1 ? ` (+${live!.length - 1})` : '')
    : recentRuns[0]
      ? harnessLabel(recentRuns[0].harness) + (recentRuns[0].model ? ' · ' + recentRuns[0].model : '')
      : '';
  const toLabel = launchLabel(launch) + (machine ? ' on ' + machine : '');
  // what the agent gets: the server builds it (task, where it stands, pm/msg how-to), so the preview is exact
  const [previewText, setPreviewText] = useState('');
  useEffect(() => {
    if (!showPreview) return;
    const h = setTimeout(() => {
      api<{ text: string }>('/api/projects/tasks/' + t.id + '/brief', { message, handoff: isHandoff, handoffNote: isHandoff ? handoffNote : '', machine })
        .then(r => setPreviewText(r.text), e => setPreviewText('(preview failed: ' + (e instanceof Error ? e.message : String(e)) + ')'));
    }, 250);
    return () => clearTimeout(h);
  }, [showPreview, isHandoff, t, message, handoffNote, machine]);
  const msgCustomized = message.trim() !== '';

  const cont = async () => {
    if (busy) return;
    if (isHandoff && !window.confirm(`Hand off task #${t.id} “${t.title}” to ${toLabel}?`)) return;
    setBusy(true);
    setLaunchReset(n => n + 1);
    try {
      const r = await startTaskRun(t.id, {
        ...runRequest(launch),
        message: message.trim(),
        handoff: isHandoff,
        handoffNote: isHandoff ? handoffNote.trim() : '',
        machine,
      });
      if (r.firstMessage && !r.firstMessage.sent) toast('The task was not sent: ' + (r.firstMessage.reason ?? '?'));
      setHandoffNote('');
      setShowPreview(false);
      setLaunchReset(n => n + 1);
      onStarted(r.address);
      setBusy(false);
    } catch (e) { errToast(isHandoff ? 'Hand off: ' : 'Start: ')(e); setBusy(false); }
  };

  const showModeSwitch = inModal || hasPrior || Boolean(t.left);

  return (
    <form className={'pt-act' + (isHandoff ? ' pt-act-handoff' : '') + (inModal ? ' pt-act-modal' : '')} onSubmit={e => { e.preventDefault(); void cont(); }}>
      <div className="pt-act-head">
        <h4 className="pt-act-h">
          {inModal ? (isHandoff ? 'With prior context' : 'Clean session') : isHandoff ? '↪ Hand off task' : hasPrior ? 'Start a fresh chat' : t.left ? 'Continue with an agent' : 'Start an agent on it'}
        </h4>
        <div className="pt-act-head-r">
          {showModeSwitch && (
            <div className="pt-viewsw" role="group" aria-label="Launch mode">
              <button type="button" className={handoff ? 'on' : ''} aria-pressed={handoff} disabled={busy}
                title="Include previous agent logs, Left off note, and an optional handoff note"
                onClick={() => setHandoff(true)}>↪ Hand off</button>
              <button type="button" className={!handoff ? 'on' : ''} aria-pressed={!handoff} disabled={busy}
                title="Start a clean agent session without handoff context"
                onClick={() => setHandoff(false)}>Fresh chat</button>
            </div>
          )}
          {onCancel && !inModal && (
            <button type="button" className="pt-act-close" disabled={busy} onClick={onCancel} aria-label="Close handoff panel" title="Close">×</button>
          )}
        </div>
      </div>

      {isHandoff && fromLabel && (
        <div className="pt-handoff-flow" aria-label="Handoff direction">
          <span className="pt-hf-pill from">
            {liveAgent && <span className={'pt-hf-dot ' + statusOf(liveAgent)} aria-hidden />}
            <span className="pt-hf-role">From</span> {fromLabel}
          </span>
          <span className="pt-hf-arrow" aria-hidden>→</span>
          <span className="pt-hf-pill to">
            <span className="pt-hf-role">To</span> {toLabel}
          </span>
        </div>
      )}

      <ProjectLaunchSettings value={launch} busy={busy}
        modelFor={h => localStorage.getItem('projects.model.' + h) || ''} onChange={setLaunch} />
      <MachinePick value={machine} onChange={setMachine} busy={busy} />

      {isHandoff && (
        <>
          <div className="pt-ctx">
            <div className="pt-ctx-head">
              <span className="pt-ctx-title">
                Context included
                <span className="pt-ctx-count">
                  {priorLogs > 0 ? ` · ${priorLogs} log${priorLogs > 1 ? 's' : ''}` : ''}
                  {t.left ? ' · Left off note' : ''}
                </span>
              </span>
              <button type="button" className="pt-ctx-toggle" onClick={() => setShowPreview(p => !p)} aria-expanded={showPreview}>
                {showPreview ? 'Hide preview' : 'Preview context'}
              </button>
            </div>
            <div className="pt-ctx-pills">
              {t.left && (
                <span className="pt-ctx-pill left" title={t.left}>
                  📝 Left off: <em>{firstLine(t.left) || 'note included'}</em>
                </span>
              )}
              {recentRuns.map(r => (
                <span key={r.id} className={'pt-ctx-pill' + (r.logPath ? ' has-log' : '')}
                  title={r.logPath ? 'JSONL log linked: ' + tildePath(r.logPath) : r.machine ? 'Remote run on ' + r.machine + ' (no local log)' : 'Run metadata only (no log path yet)'}>
                  <span>{harnessLabel(r.harness)}{r.model ? ' · ' + r.model : ''}</span>
                  <span className="pt-ctx-age">{sinceLabel(r.updated)}</span>
                  <span className={'pt-ctx-tag' + (r.logPath ? ' ok' : '')}>{r.logPath ? 'log ✓' : r.machine ? r.machine : 'meta'}</span>
                </span>
              ))}
              {!recentRuns.length && liveAgent && (
                <span className="pt-ctx-pill">
                  <span>{harnessLabel(programOf(liveAgent))}</span>
                  <span className="pt-ctx-tag">live</span>
                </span>
              )}
            </div>
          </div>

          <label className="pt-message">Handoff note <span className="pt-opt">(optional)</span>
            <span className="pj-dict-row">
              <textarea ref={noteRef} rows={2} value={handoffNote} disabled={busy}
                placeholder="What should the next agent know, check, or finish? — ⌘↵ to hand off"
                onChange={e => setHandoffNote(e.target.value)}
                onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
              <DictateButton value={handoffNote} onText={setHandoffNote} field={noteRef} source="projects" disabled={busy} resetKey={launchReset} />
            </span>
          </label>
        </>
      )}

      {(!isHandoff || showMsg) ? (
        <label className="pt-message">
          <span className="pt-msg-hdr">
            <span>Extra instructions <span className="pt-opt">(optional; the agent always gets the task, its notes and how to use pm)</span></span>
            {isHandoff ? <button type="button" className="pt-ctx-toggle" onClick={() => setShowMsg(false)}>Hide</button>
              : <button type="button" className="pt-ctx-toggle" onClick={() => setShowPreview(p => !p)} aria-expanded={showPreview}>{showPreview ? 'Hide preview' : 'Preview what the agent gets'}</button>}
          </span>
          <span className="pj-dict-row">
            <textarea ref={msgRef} rows={2} value={message} disabled={busy} placeholder="Anything to add for this run? — ⌘↵ to start" onChange={e => setMessage(e.target.value)}
              onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
            <DictateButton value={message} onText={setMessage} field={msgRef} source="projects" disabled={busy} resetKey={launchReset} />
          </span>
        </label>
      ) : (
        <div className="pt-msg-collapsed">
          <button type="button" className="pt-ctx-toggle" onClick={() => setShowMsg(true)}>
            {msgCustomized ? '✎ Extra instructions (added)' : '✎ Add instructions'}
          </button>
          <span className="pt-msg-preview" title={message}>{message}</span>
        </div>
      )}

      {showPreview && previewText && <pre className="pt-ctx-pre">{previewText}</pre>}

      <div className="pt-act-foot">
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Starting…' : (isHandoff ? '↪ Hand off to ' : (t.left && !hasPrior ? 'Continue in ' : '▶ Start in ')) + harnesses[launch.harness] + (launch.harness === 'claude' && launch.chrome && !machine ? ' + Browser' : '') + (machine ? ' on ' + machine : '')}
        </button>
        {onCancel && <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>}
        <span className="pt-act-hint">⌘↵</span>
      </div>
    </form>
  );
}


/** The machine a task's agents start on, remembered per project ("" = this Mac). */
function useMachineFor(project: string): [string, (m: string) => void] {
  const key = 'projects.machine.' + project;
  const [m, setM] = useState(() => localStorage.getItem(key) || '');
  return [m, (v: string) => { setM(v); if (v) localStorage.setItem(key, v); else localStorage.removeItem(key); }];
}

/** Machine: this Mac or another herdr-core machine (hc machine add). Hidden when there is none. */
function MachinePick({ value, onChange, busy }: { value: string; onChange: (m: string) => void; busy: boolean }) {
  const [ms, setMs] = useState<HMachine[] | null>(null);
  useEffect(() => { listMachines().then(setMs, () => setMs([])); }, []);
  if (!ms || (!ms.length && !value)) return null;
  const opts = [{ name: '', state: 'connected' }, ...ms];
  if (value && !ms.some(m => m.name === value)) opts.push({ name: value, state: 'unknown' });
  return (
    <fieldset className="project-effort" disabled={busy}>
      <legend>Machine</legend>
      <div className="project-effort-options">
        {opts.map(m => (
          <label key={m.name} title={m.name ? 'Run on ' + m.name + ' (herdr-core machine), in its clone of the repo' : 'Run on this Mac'}>
            <input type="radio" name="pt-machine" checked={value === m.name} disabled={!!m.name && m.state !== 'connected' && value !== m.name}
              onChange={() => onChange(m.name)} />
            <span>{m.name || 'This Mac'}{m.name && m.state !== 'connected' ? ' (' + m.state + ')' : ''}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

// ---------- agents on tasks, live: herdr-core's terminals followed while Projects is visible ----------
const RANK: Record<AgentStatus, number> = { blocked: 0, error: 0, working: 1, done: 2, idle: 3, unknown: 4 };
// on a task row: say it is the agent's state, not the task's ("Done" next to "in progress" read as a contradiction)
const ROW_LABEL: Record<AgentStatus, string> = { working: 'Agent working', blocked: 'Needs you', error: 'Agent error', done: 'Agent finished', idle: 'Agent idle', unknown: '' };
const STATUS_LABEL: Record<AgentStatus, string> = { working: 'Working', blocked: 'Needs you', error: 'Error', done: 'Done', idle: 'Idle', unknown: '' };

function useTerminals(visible: boolean) {
  const [terms, setTerms] = useState(new Map<string, HTerminal>());
  useEffect(() => {
    if (!visible) return;
    let pend: HEvent[] = [], timer = 0;
    const stop = follow({
      snapshot: ts => { pend = []; setTerms(new Map(ts.map(t => [t.address, t]))); },
      event: e => { // batched: status/turn events can come fast
        pend.push(e);
        if (!timer) timer = window.setTimeout(() => { timer = 0; const es = pend; pend = []; setTerms(m => es.reduce(applyEvent, m)); }, 150);
      },
      down: () => setTerms(new Map()),
    });
    return () => { stop(); clearTimeout(timer); };
  }, [visible]);
  return terms;
}

/** On a project's header: how many of its agents need you / are working. */
/** Live agents that belong to no task yet: each can be opened in Agents or attached to a task (POST /api/projects/attach). */
function UnsortedAgents({ ts }: { ts: HTerminal[] }) {
  const name = (x: HTerminal) => (machineOf(x.address) ? machineOf(x.address) + ' · ' : '') + whereOf(x).filter(Boolean).join(' › ');
  return (
    <section className="pj pj-unsorted" aria-label="Agents on no task">
      <h3 className="pj-h"><span className="pj-n">Unsorted agents</span><span className="pj-c">{ts.length} running on no task</span><LiveCount ts={ts} /></h3>
      {ts.map(x => (
        <div key={x.address} className="pj-us-row">
          <span className="pj-us-t" title={x.title || name(x)}>{programOf(x)} · {x.title || name(x)}</span>
          <span className="pj-us-w">{name(x)}</span>
          <button type="button" onClick={() => go('/agents/' + encodeURIComponent(x.address))} title="Open it in Agents">↗</button>
          <button type="button" className="primary" onClick={() => openAttachTask({ terminal: x.address, label: programOf(x) + ' · ' + name(x), title: x.title || undefined })}
            title="Record it on a task, or a new one (project unsorted if it has none)">📌 Attach…</button>
        </div>
      ))}
    </section>
  );
}

function LiveCount({ ts }: { ts: HTerminal[] }) {
  let need = 0, work = 0;
  for (const t of ts) { const s = statusOf(t); if (s === 'blocked' || s === 'error') need++; else if (s === 'working') work++; }
  if (!need && !work) return null;
  return <span className="pj-live">
    {need > 0 && <span className="pt-live blocked"><i />{need} need{need === 1 ? 's' : ''} you</span>}
    {work > 0 && <span className="pt-live working"><i />{work} working</span>}
  </span>;
}

const KEY: Record<string, string> = { '\r': 'enter', '\x1b': 'esc' };

/** The task's agent, right here: its conversation (as in Agents → Chat), a box to answer it, and a way to the full view. */
const LIVE_VIEW_KEY = 'pt.liveView';

function TaskLive({ ts, visible, pick, onPick, boxRef, onHandoff }: { ts: HTerminal[]; visible: boolean; pick: string; onPick: (addr: string) => void; boxRef?: React.RefObject<HTMLDivElement | null>; onHandoff?: () => void }) {
  // Chat (the conversation) or Terminal (the live terminal), as in Agents; remembered
  const [view, setViewState] = useState<'chat' | 'term'>(() => (localStorage.getItem(LIVE_VIEW_KEY) === 'term' ? 'term' : 'chat'));
  const setView = (v: 'chat' | 'term') => { setViewState(v); localStorage.setItem(LIVE_VIEW_KEY, v); };
  const cur = ts.find(x => x.address === pick) ?? ts[0];
  const [line, setLine] = useState('');
  const [shots, setShots] = useState<File[]>([]);
  const [drag, setDrag] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendReset, setSendReset] = useState(0);
  const lineRef = useRef<HTMLTextAreaElement>(null);
  const shotInputRef = useRef<HTMLInputElement>(null);
  const acceptShots = (list: File[]) => addShots(list, setShots);
  const st = statusOf(cur);
  const keys = (s: string) => { void herdr('terminal.keys', { terminal: cur.address, keys: [KEY[s] ?? s] }).catch(errToast('Keys: ')); };
  const send = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = line.trim();
    if ((!text && !shots.length) || sending) return;
    setSending(true);
    setSendReset(n => n + 1);
    try {
      const paths = shots.length ? await uploadAgentShots(shots) : [];
      const payload = joinWithShots(text, paths);
      await herdr('terminal.send', { terminal: cur.address, text: payload });
      noteSent(cur.address, payload);
      setLine('');
      setShots([]);
      setSendReset(n => n + 1);
    } catch (err) { errToast('Send: ')(err); }
    setSending(false);
  };
  return (
    <div ref={boxRef} className="pt-livebox">
      <div className="pt-livebar">
        {ts.length > 1 ? ts.map(x => (
          <button key={x.address} type="button" className={'pt-livetab' + (x === cur ? ' on' : '')} onClick={() => onPick(x.address)}>
            <span className={'pt-live ' + statusOf(x)}><i />{STATUS_LABEL[statusOf(x)] || 'Live'}</span> {harnessLabel(programOf(x))} {x.address}
          </button>
        )) : <span className={'pt-live ' + st} title={bgOnly(cur) ? 'Its turn is over; a background shell it started (' + cur.status?.msg + ') still runs' : undefined}><i />{STATUS_LABEL[st] || 'Live'}{bgOnly(cur) ? ' · shell running' : ''}</span>}
        {ts.length === 1 && <span className="pt-livep">{harnessLabel(programOf(cur))}{machineOf(cur.address) ? ' on ' + machineOf(cur.address) : ''} · {cur.address}</span>}
        <span className="grow" />
        {onHandoff && (
          <button type="button" className="pt-handoff-btn" onClick={onHandoff} title="Hand off this task to another agent">
            <span aria-hidden>↪</span><span className="pt-hb-lbl"> Hand off</span>
          </button>
        )}
        <span className="pt-viewsw" role="group" aria-label="View">
          <button type="button" className={view === 'chat' ? 'on' : ''} aria-pressed={view === 'chat'} title="The agent's conversation as messages" onClick={() => setView('chat')}>💬 Chat</button>
          <button type="button" className={view === 'term' ? 'on' : ''} aria-pressed={view === 'term'} title="The live terminal, fitted to this box (keys you type go to it)" onClick={() => setView('term')}>⌨ Terminal</button>
        </span>
        <button type="button" className="pt-toagents" onClick={() => go('/agents/' + encodeURIComponent(cur.address))} title="Also open it in Agents (full screen)" aria-label="Open in Agents">↗</button>
      </div>
      {view === 'chat'
        ? <div className="pt-livechat"><AgentChat t={cur} visible={visible} onKeys={keys} /></div>
        : <div className="pt-liveterm"><div className="pt-livetermbox"><MiniTerm key={cur.address} address={cur.address} visible={visible} /></div><AgentStatusBar t={cur} visible={visible} /></div>}
      <div className={'pt-livesend-wrap' + (drag ? ' drag' : '')}
        onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true); } }}
        onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false); }}
        onDrop={e => { setDrag(false); const fs = [...e.dataTransfer.files]; if (fs.length) { e.preventDefault(); acceptShots(fs); } }}>
        <ShotStrip files={shots} onRemove={i => setShots(fs => fs.filter((_, j) => j !== i))} onClear={() => setShots([])} />
        <form className="pt-livesend" onSubmit={send}
          onPaste={e => { const fs = clipboardShots(e); if (fs.length) { e.preventDefault(); acceptShots(fs); } }}>
          <textarea ref={lineRef} rows={1} value={line} disabled={sending} placeholder={'Message the agent' + (st === 'working' ? ' (it gets it when it is free)' : '') + ' — ⌘↵ sends'}
            onChange={e => setLine(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }} />
          <input ref={shotInputRef} type="file" accept={SHOT_ACCEPT} multiple style={{ display: 'none' }}
            onChange={e => { const fs = [...(e.target.files || [])]; e.target.value = ''; if (fs.length) acceptShots(fs); }} />
          <button type="button" className="pj-attach" disabled={sending} title="Attach screenshot (or paste / drop)" aria-label="Attach screenshot"
            onClick={() => shotInputRef.current?.click()}>📎</button>
          <DictateButton value={line} onText={setLine} field={lineRef} source="projects" disabled={sending} resetKey={sendReset} />
          <button type="submit" className="primary" disabled={sending || (!line.trim() && !shots.length)}>{sending ? '…' : 'Send'}</button>
        </form>
      </div>
    </div>
  );
}
