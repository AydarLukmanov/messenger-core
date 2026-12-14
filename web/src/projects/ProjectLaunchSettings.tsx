// How agents start on a task: harness, model, effort, permissions, saved presets.
// Model lists and presets come from the server (GET /api/projects/launch, launch_options.go), so
// `pm start <id> [preset]` and agents see the same presets; the first preset is the default.
import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import './projectlaunch.css';
import { SESSION } from '../core/api';
import { toast } from '../core/store';
import { promptDialog } from '../ui/confirm';

export const harnesses = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
export type Harness = keyof typeof harnesses;
export type LaunchSettings = { harness: Harness; model: string; effort: string; chrome?: boolean; permissions?: string };
type Preset = LaunchSettings & { name: string };

const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
const agyLevels = ['low', 'medium', 'high', 'xhigh'];
const efforts = (h: Harness) => h === 'codex' ? [...levels, 'ultra'] : h === 'agy' ? agyLevels : levels;
const isAgyOrchestrator = (h: Harness, model: string) => h === 'agy' && model.trim().startsWith('gemini-pro-orchestrator');

/** Splits old effort-suffixed Antigravity models (e.g. gemini-4-neon-medium → gemini-4-neon + medium) so --model and --effort never conflict. */
export function normalizeLaunchSettings(v: LaunchSettings): LaunchSettings {
  if (v.harness !== 'agy') return v;
  let model = v.model.trim();
  let effort = v.effort;
  const dash = model.lastIndexOf('-');
  if (dash > 0 && agyLevels.includes(model.slice(dash + 1))) {
    if (!effort) effort = model.slice(dash + 1);
    model = model.slice(0, dash);
  }
  if (effort && !agyLevels.includes(effort)) effort = '';
  if (model.startsWith('gemini-pro-orchestrator')) effort = '';
  return model === v.model && effort === v.effort ? v : { ...v, model, effort };
}
/** Permission levels per harness ('' = the harness's own config); the server maps them to CLI flags (projects_runs.go permissionFlags). */
const permissionLabels: Record<string, [string, string]> = {
  '': ['Default', "The harness's own settings"],
  plan: ['Read-only', 'Plan mode / read-only sandbox: no edits'],
  ask: ['Ask first', 'Ask before edits and commands'],
  edits: ['Accept edits', 'Edit files freely, ask for commands'],
  auto: ['Auto', 'Automatic review of risky actions'],
  full: ['Full access', 'No prompts, no sandbox'],
};
const permissionLevels = (h: Harness) =>
  h === 'claude' ? ['plan', 'ask', 'edits', 'auto', 'full'] : h === 'codex' ? ['plan', 'auto', 'full'] : ['plan', 'edits', 'auto', 'full'];
export const permissionName = (level: string) => permissionLabels[level]?.[0] || level;
/** The saved permission level for a harness, dropped if that harness doesn't offer it. */
export function savedPermissions(h: Harness) {
  const v = localStorage.getItem('projects.permissions.' + h) || '';
  return permissionLevels(h).includes(v) ? v : '';
}
/** The last launch settings picked anywhere (Projects, the 🗣 dictate dialog), from localStorage. */
export function savedLaunchSettings(): LaunchSettings {
  const saved = localStorage.getItem('projects.harness');
  const harness: Harness = saved === 'codex' || saved === 'agy' ? saved : 'claude';
  return normalizeLaunchSettings({ harness, model: localStorage.getItem('projects.model.' + harness) || '', effort: localStorage.getItem('projects.effort.' + harness) || '',
    chrome: localStorage.getItem('projects.chrome') === '1', permissions: savedPermissions(harness) });
}
/** Remembers what the user picked, so the next launch anywhere starts from it. */
export function saveLaunchSettings(next: LaunchSettings) {
  const n = normalizeLaunchSettings(next);
  try {
    if (n.harness === 'claude') localStorage.setItem('projects.chrome', n.chrome ? '1' : '');
    localStorage.setItem('projects.harness', n.harness);
    localStorage.setItem('projects.model.' + n.harness, n.model);
    localStorage.setItem('projects.effort.' + n.harness, n.effort);
    localStorage.setItem('projects.permissions.' + n.harness, n.permissions || '');
  } catch { /* ignore */ }
}
/** [settings, change (saved), set (not saved, e.g. a suggestion)]: the one state behind every launch picker. */
export function useLaunchSettings() {
  const [value, set] = useState(savedLaunchSettings);
  const change = (next: LaunchSettings) => { set(next); saveLaunchSettings(next); };
  return [value, change, set] as const;
}
/** "Claude Code + Browser · opus · high": what a launch will run. */
export const launchLabel = (v: LaunchSettings) => harnesses[v.harness] + (v.harness === 'claude' && v.chrome ? ' + Browser' : '') +
  (v.model.trim() ? ' · ' + v.model.trim() : '') + (v.effort ? ' · ' + (v.effort === 'xhigh' ? 'extra high' : v.effort) : '') +
  (v.permissions ? ' · ' + permissionName(v.permissions) : '');
/** What startTaskRun takes. */
export const runRequest = (v: LaunchSettings) => {
  const n = normalizeLaunchSettings(v);
  return { harness: n.harness, model: n.model.trim(), effort: n.effort, permissions: n.permissions || '', chrome: n.harness === 'claude' && Boolean(n.chrome) };
};

type LaunchState = { presets: Preset[]; stored: boolean; harnesses: { id: Harness; models: string[]; efforts?: string[]; modelEfforts?: Record<string, string[]> }[] };
let launch: LaunchState | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
function setLaunch(next: LaunchState) { launch = next; listeners.forEach(f => f()); }
function subscribe(f: () => void) { listeners.add(f); return () => { listeners.delete(f); }; }
async function postPresets(presets: Preset[]) {
  const r = await fetch('/api/projects/launch/presets', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Messenger': '1', 'X-Session': SESSION }, body: JSON.stringify({ presets }) });
  if (!r.ok) throw new Error((await r.text()).trim() || r.statusText);
  setLaunch(await r.json());
}
/** Presets saved in this browser before they moved to the server: uploaded once, then removed. */
const oldKey = 'projects.launchPresets';
function oldPresets(): Preset[] {
  try {
    const data = JSON.parse(localStorage.getItem(oldKey) || '[]');
    return Array.isArray(data) ? data.filter(p => p && typeof p.name === 'string' && p.name && Object.hasOwn(harnesses, p.harness)) : [];
  } catch { return []; }
}
function loadLaunch() {
  return loading ||= fetch('/api/projects/launch', { headers: { 'X-Session': SESSION } }).then(r => r.ok ? r.json() : Promise.reject(new Error(r.statusText)))
    .then(async (st: LaunchState) => {
      setLaunch(st);
      const old = oldPresets();
      if (old.length) {
        const names = new Set(old.map(p => p.name.toLowerCase()));
        const clash = (n: string) => Object.hasOwn(harnesses, n.toLowerCase()) || n.toLowerCase() === 'claude-code' || n.toLowerCase() === 'antigravity';
        await postPresets([...old.map(p => clash(p.name) ? { ...p, name: p.name + ' preset' } : p),
          ...(st.stored ? st.presets.filter(p => !names.has(p.name.toLowerCase())) : [])]);
        localStorage.removeItem(oldKey);
      }
    }).catch(() => { loading = null; });
}
/** Presets and model lists from the server; [] until loaded. */
function useLaunch() {
  useEffect(() => { void loadLaunch(); }, []);
  return useSyncExternalStore(subscribe, () => launch);
}

export function ProjectLaunchSettings({ value, busy, onChange, modelFor }: {
  value: LaunchSettings; busy: boolean; onChange: (next: LaunchSettings) => void; modelFor: (h: Harness) => string;
}) {
  const id = useId();
  const modeId = useId();
  const permId = useId();
  const st = useLaunch();
  const presets = st?.presets || [];
  const norm = normalizeLaunchSettings(value);
  const { harness, model, effort } = norm;
  const harnessCfg = st?.harnesses.find(h => h.id === harness);
  const models = harnessCfg?.models || [];
  const effortsOf = (m: string) => harnessCfg?.modelEfforts?.[m.trim()] || harnessCfg?.efforts || efforts(harness);
  const effortChoices = effortsOf(model);
  /** Another model: an effort it doesn't take goes back to Default. */
  const withModel = (m: string) => onChange(normalizeLaunchSettings({ ...norm, model: m, effort: effortsOf(m).includes(effort) ? effort : '' }));
  const noEffort = isAgyOrchestrator(harness, model);
  const permissions = permissionLevels(harness).includes(value.permissions || '') ? value.permissions || '' : '';
  const chrome = harness === 'claude' && Boolean(value.chrome);
  const selected = presets.find(p => p.harness === harness && p.model === model.trim() && p.effort === effort && Boolean(p.chrome) === chrome && (p.permissions || '') === permissions);
  const choices = [...new Set([...models, ...presets.filter(p => p.harness === harness).map(p => p.model), model].filter(Boolean))];
  async function chooseModel(option: string) {
    if (option === 'custom') {
      const custom = await promptDialog({ title: 'Use a custom model', label: 'Model ID', ok: 'Use model',
        initial: models.includes(model) ? '' : model });
      if (custom) withModel(custom);
    } else {
      withModel(option.slice('model:'.length));
    }
  }
  async function save() {
    const taken = (v: string) => presets.some(p => p.name.toLowerCase() === v.trim().toLowerCase());
    const name = await promptDialog({ title: 'Save launch preset', label: 'Preset name (also for pm start <task> <name>)', ok: 'Save',
      validate: v => !v.trim() ? 'Enter a name' : taken(v) ? 'Name already in use' : Object.hasOwn(harnesses, v.trim().toLowerCase()) ? 'That is a harness name' : '' });
    if (!name) return;
    try {
      await postPresets([...presets, { name: name.trim(), harness, model: model.trim(), effort, chrome, permissions }]);
      toast('Saved preset ' + name.trim());
    } catch (e) { toast('Could not save the preset: ' + (e as Error).message); }
  }
  async function edit(action: 'default' | 'delete') {
    if (!selected) return;
    const rest = presets.filter(p => p !== selected);
    try {
      await postPresets(action === 'default' ? [selected, ...rest] : rest);
      toast(action === 'default' ? selected.name + ' is now the default preset' : 'Deleted preset ' + selected.name);
    } catch (e) { toast('Could not change presets: ' + (e as Error).message); }
  }
  return <div className="project-launch-settings">
    <div className="project-launch-pickers">
    {presets.length > 0 && <label>Preset
      <select value={selected?.name || ''} disabled={busy} onChange={e => {
        const p = presets.find(p => p.name === e.target.value);
        if (p) onChange({ harness: p.harness, model: p.model, effort: p.effort, chrome: p.harness === 'claude' && Boolean(p.chrome), permissions: p.permissions || '' });
      }}><option value="" disabled>Choose preset</option>{presets.map((p, i) => <option key={p.name} value={p.name}>{p.name}{i === 0 ? ' (default)' : ''}</option>)}</select>
    </label>}
    <label>Harness<select value={harness} disabled={busy} onChange={e => {
      const next = e.target.value as Harness;
      onChange(normalizeLaunchSettings({ harness: next, model: modelFor(next), effort: localStorage.getItem('projects.effort.' + next) || '', chrome: next === 'claude' && localStorage.getItem('projects.chrome') === '1', permissions: savedPermissions(next) }));
    }}>{Object.entries(harnesses).map(([h, name]) => <option key={h} value={h}>{name}</option>)}</select></label>
    <label>Model
      <select value={'model:' + model} disabled={busy} onChange={e => void chooseModel(e.target.value)}>
        <option value="model:">Harness default</option>
        {choices.map(m => <option key={m} value={'model:' + m}>{m}</option>)}
        <option value="custom">Enter custom model…</option>
      </select>
    </label>
    </div>
    {harness === 'claude' && (
      <fieldset className="project-effort project-mode" disabled={busy}>
        <legend>Browser</legend>
        <div className="project-effort-options">
          <label title="No Chrome browser tools in the chat (turn on later with /chrome)">
            <input type="radio" name={modeId} value="code" checked={!chrome}
              onChange={() => onChange({ ...value, chrome: false })} />
            <span>No browser</span>
          </label>
          <label title="Starts with Chrome browser access (--chrome)">
            <input type="radio" name={modeId} value="chrome" checked={chrome}
              onChange={() => onChange({ ...value, chrome: true })} />
            <span>With browser</span>
          </label>
        </div>
      </fieldset>
    )}
    <fieldset className="project-effort" disabled={busy || noEffort} title={noEffort ? "Orchestrator models don't take a reasoning effort" : undefined}>
      <legend>Reasoning effort</legend>
      <div className="project-effort-options">
        {['', ...effortChoices].map(level =>
          <label key={level}>
            <input type="radio" name={id} value={level} checked={effort === level}
              onChange={() => onChange({ ...norm, effort: level })} />
            <span>{level === 'xhigh' ? 'Extra high' : level || 'Default'}</span>
          </label>
        )}
      </div>
    </fieldset>
    <fieldset className="project-effort" disabled={busy}>
      <legend>Permissions</legend>
      <div className="project-effort-options">
        {['', ...permissionLevels(harness)].map(level =>
          <label key={level} title={permissionLabels[level][1]}>
            <input type="radio" name={permId} value={level} checked={permissions === level}
              onChange={() => onChange({ ...norm, permissions: level })} />
            <span>{permissionLabels[level][0]}</span>
          </label>
        )}
      </div>
    </fieldset>
    <div className="project-launch-presets">
      <button type="button" disabled={busy || !!selected} onClick={() => void save()}>Save preset…</button>
      {selected && selected !== presets[0] && <button type="button" disabled={busy} onClick={() => void edit('default')}>Make default</button>}
      {selected && <button type="button" disabled={busy} onClick={() => void edit('delete')}>Delete preset</button>}
    </div>
  </div>;
}
