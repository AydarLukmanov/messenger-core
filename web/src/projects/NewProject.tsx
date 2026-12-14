import { useEffect, useRef, useState } from 'react';
import { api } from '../core/api';
import { startTaskRun } from '../agents/herdrClient';
import { harnesses, savedPermissions, type Harness } from './ProjectLaunchSettings';
import { DictateButton } from '../voice/DictateButton';
import { errToast, toast } from '../core/store';

// Agents work in the root project's repo when asked to set one up.
const ROOT = 'life';
const ROOT_REPO = '~/projects';

const slug = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** "New project" card: create it directly (pm project <name> --about …), or hand it to an agent as a task in `life`. */
export function NewProject({ existing, onDone, onCancel }: { existing: string[]; onDone: (name: string, taskId?: number) => void; onCancel: () => void }) {
  const [name, setName] = useState('');
  const [repo, setRepo] = useState('');
  const [about, setAbout] = useState('');
  const [busy, setBusy] = useState('');
  const nameRef = useRef<HTMLInputElement>(null);
  const aboutRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { nameRef.current?.focus(); }, []);

  const n = slug(name);
  const taken = !!n && existing.includes(n);
  const harness = (localStorage.getItem('projects.harness') as Harness) || 'claude';

  const create = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!n || taken || busy) return;
    setBusy('create');
    try {
      const r = await api<{ name: string }>('/api/projects', { name: n, about: about.trim(), repo: repo.trim() });
      toast('Project ' + r.name + ' created');
      onDone(r.name);
    } catch (err) {
      errToast('New project: ')(err);
    } finally {
      setBusy('');
    }
  };

  const askAgent = async () => {
    if (busy || (!n && !about.trim() && !repo.trim())) return;
    setBusy('agent');
    try {
      const what = [
        n && 'Name: ' + n,
        repo.trim() && 'Repo: ' + repo.trim(),
        about.trim() && 'What it is: ' + about.trim(),
      ].filter(Boolean).join('\n');
      const body = 'Set up a new project in pm.\n\n' + what + '\n\n' +
        'Look at the repo (if any), pick a short kebab-case name if none is given, and create it with ' +
        '`pm project <name> --about "Repos: <repo>. <what it is, which goal from goals.md>"`. ' +
        'Add the first obvious tasks with `pm add`. Ask me only if something is genuinely unclear.';
      const { id } = await api<{ id: number }>('/api/projects/tasks', {
        project: ROOT,
        title: 'Set up project ' + (n || repo.trim() || 'from my notes'),
        body,
        doneWhen: 'the project shows in Projects with a description',
        repo: ROOT_REPO,
      });
      try {
        await startTaskRun(id, {
          harness,
          model: localStorage.getItem('projects.model.' + harness) || '',
          effort: localStorage.getItem('projects.effort.' + harness) || '',
          permissions: savedPermissions(harness),
        });
        toast('Agent started on #' + id);
      } catch (err) {
        errToast('Added #' + id + ' in ' + ROOT + ', but could not start: ')(err);
      }
      onDone(ROOT, id);
    } catch (err) {
      errToast('Ask agent: ')(err);
    } finally {
      setBusy('');
    }
  };

  return (
    <form className="pj-add pj-newproj" onSubmit={e => void create(e)} onKeyDown={e => { if (e.key === 'Escape') onCancel(); }}>
      <div className="pj-newproj-h"><b>New project</b><button type="button" className="pj-newproj-x" aria-label="Close" onClick={onCancel}>✕</button></div>
      <p className="pj-newproj-help">
        A project is a name and a short description (what it is, which repo). Tasks live inside projects.
        Agents create them too: in any agent chat just say <i>“make a project for ~/apps/foo”</i> and it runs <code>pm project</code>.
      </p>
      <div className="pj-add-fields">
        <input ref={nameRef} type="text" placeholder="Name, e.g. my-app" aria-label="Project name" value={name} onChange={e => setName(e.target.value)} disabled={!!busy} />
        <input type="text" placeholder="Repo, e.g. ~/apps/my-app (optional)" aria-label="Repo" value={repo} onChange={e => setRepo(e.target.value)} disabled={!!busy} />
      </div>
      {name.trim() && n !== name.trim() && !taken && <span className="pj-newproj-note">Will be saved as <code>{n || '…'}</code></span>}
      {taken && <span className="pj-newproj-note err">A project named <code>{n}</code> already exists</span>}
      <div className="pj-dict-row">
        <textarea ref={aboutRef} rows={2} placeholder="What it is, what for (optional)" aria-label="About" value={about} onChange={e => setAbout(e.target.value)} disabled={!!busy}
          onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); void create(); } }} />
        <DictateButton value={about} onText={setAbout} field={aboutRef} source="projects" disabled={!!busy} />
      </div>
      <div className="pj-add-run-acts">
        <button type="submit" className="primary" disabled={!!busy || !n || taken}>{busy === 'create' ? 'Creating…' : 'Create'}</button>
        <button type="button" disabled={!!busy || (!n && !about.trim() && !repo.trim())} onClick={() => void askAgent()}
          title={'Adds a task in ' + ROOT + ' and starts ' + harnesses[harness] + ': it looks at the repo, writes the description and first tasks'}>
          {busy === 'agent' ? 'Starting…' : '▶ Ask an agent'}
        </button>
        <button type="button" disabled={!!busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
