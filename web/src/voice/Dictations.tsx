import { useEffect, useState } from 'react';
import { api } from '../core/api';
import { errToast, toast } from '../core/store';
import { confirmDialog } from '../ui';
import { copyText } from '../core/util';
import '../css/meds.css';

// Dictation history (voice_dictations.go): every ChatGPT dictation is saved on the computer as it is heard,
// so a text that didn't make it into the box can be copied from here.
type Dictation = { id: string; startedAt: number; updatedAt: number; source: string; text: string };

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const SOURCE: Record<string, string> = { composer: 'Chat', agents: 'Agents', projects: 'Projects', quick: 'Quick 🗣' };

export function Dictations({ visible }: { visible: boolean }) {
  const [list, setList] = useState<Dictation[] | null>(null);
  const [problem, setProblem] = useState('');
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!visible) return;
    let active = true, timer = 0;
    const load = async () => {
      try { const l = await api<Dictation[]>('/api/dictations'); if (active) { setList(l); setProblem(''); } }
      catch { if (active) setProblem('Could not reach Messenger.'); }
      finally { if (active) timer = window.setTimeout(load, 5000); } // a dictation in progress shows up as it grows
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [visible, refresh]);

  const copy = (d: Dictation) => copyText(d.text).then(() => toast('Copied'), errToast('Could not copy: '));
  const remove = async (d: Dictation) => {
    if (!await confirmDialog({ title: 'Delete this dictation?', body: d.text.slice(0, 160) + (d.text.length > 160 ? '…' : ''), ok: 'Delete', danger: true })) return;
    try { await api('/api/dictations/' + encodeURIComponent(d.id) + '/remove', {}); setList(l => l?.filter(x => x.id !== d.id) ?? null); }
    catch (e) { errToast('Could not delete: ')(e); }
  };

  return <section className="meds">
    <header className="meds-header"><h1>Dictations</h1><button onClick={() => setRefresh(n => n + 1)}>Refresh</button></header>
    <div className="meds-content">
      {problem && <p role="status" className="meds-error">{problem}</p>}
      {!list && !problem && <p role="status">Loading…</p>}
      {list?.length === 0 && <p role="status">No dictations yet. Everything you dictate with 🗣 (chat, Projects, Agents) is saved here.</p>}
      {list?.map(d => {
        const long = d.text.length > 400, full = open[d.id] || !long;
        return <section key={d.id} className="meds-card dict-card">
          <div className="dict-head">
            <time dateTime={new Date(d.startedAt).toISOString()}>{when.format(d.startedAt)}</time>
            {SOURCE[d.source] && <span className="dict-src">{SOURCE[d.source]}</span>}
            <span className="dict-src">{d.text.split(/\s+/).length} words</span>
            <span className="dict-sp" />
            <button type="button" onClick={() => void copy(d)}>Copy</button>
            <button type="button" className="dict-del" title="Delete" aria-label="Delete" onClick={() => void remove(d)}>✕</button>
          </div>
          <p className="dict-text">{full ? d.text : d.text.slice(0, 400) + '…'}</p>
          {long && <button type="button" className="dict-more" onClick={() => setOpen(o => ({ ...o, [d.id]: !o[d.id] }))}>{full ? 'Show less' : 'Show all'}</button>}
        </section>;
      })}
    </div>
  </section>;
}
