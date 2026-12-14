// Meds view: log medication doses and see when each was last taken.
import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { api } from '../core/api';
import { confirmDialog, IconButton, showToast } from '../ui';
import '../css/meds.css';

interface Dose {
  id: number;
  medication: string;
  amount: string;
  takenAt: number;
}

const DOSES = '/api/meds/doses';
const DAY_MS = 24 * 60 * 60 * 1000;
const HISTORY_PAGE = 40;
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const dayThisYear = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const dayOtherYear = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });

const sameMed = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const doseLabel = (d: { medication: string; amount: string }) => d.medication + (d.amount ? ' · ' + d.amount : '');

function localMinute(date: Date) {
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 16);
}

function startOfDay(ms: number) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "Today", "Yesterday", or a short date (with the year when it isn't this one). */
function dayLabel(ms: number, now: number) {
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / DAY_MS);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return (new Date(ms).getFullYear() === new Date(now).getFullYear() ? dayThisYear : dayOtherYear).format(ms);
}

/** A time of day, prefixed with Today / Yesterday / the date when it isn't today. */
function whenLabel(ms: number, now: number) {
  return dayLabel(ms, now) + ', ' + clock.format(ms);
}

/** A span as "45 min", "10 h 59 min", "2 d 3 h". */
function span(ms: number) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${Math.floor(minutes / 1440)} d ${Math.floor(minutes / 60) % 24} h`;
}

function DoseTime({ value, children }: { value: number; children?: React.ReactNode }) {
  return <time dateTime={new Date(value).toISOString()} title={dateTime.format(value)}>{children ?? dateTime.format(value)}</time>;
}

export function Meds({ visible }: { visible: boolean }) {
  const [doses, setDoses] = useState<Dose[] | null>(null);
  const [medication, setMedication] = useState('');
  const [amount, setAmount] = useState('');
  // The amount the form filled in itself (from the last dose of the medication); typing over it turns that off.
  const [autoAmount, setAutoAmount] = useState<string | null>('');
  const [takenAt, setTakenAt] = useState(''); // '' = now
  const [editingHistory, setEditingHistory] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [shown, setShown] = useState(HISTORY_PAGE);

  useEffect(() => {
    if (!visible) return;
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 15_000);
    return () => window.clearInterval(timer);
  }, [visible]);

  useEffect(() => {
    if (!visible || busy) return;
    let active = true;
    setLoading(true);
    setLoadError('');
    api<Dose[]>(DOSES).then(
      list => { if (active) setDoses(list); },
      err => { if (active) setLoadError(err.message); },
    ).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [visible, busy, refresh]);

  const latest = doses?.[0];
  const elapsed = latest ? Math.max(0, now - latest.takenAt) : 0;
  // Only the first load (and saving / removing) locks the form; a background refresh keeps it usable.
  const blocked = busy || (loading && !doses);

  // Recent distinct medication + amount pairs, to fill the form in one tap.
  const recent = useMemo(() => {
    const seen = new Set<string>(), out: Dose[] = [];
    for (const d of doses ?? []) {
      const key = d.medication.trim().toLowerCase() + '\u0000' + d.amount.trim().toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(d);
      if (out.length === 4) break;
    }
    return out;
  }, [doses]);

  // History grouped by day, each dose with the gap since the previous dose of the same medication.
  const groups = useMemo(() => {
    const list = doses ?? [];
    const out: { day: number; items: { dose: Dose; gap: number | null }[] }[] = [];
    list.slice(0, shown).forEach((dose, i) => {
      const prev = list.slice(i + 1).find(d => sameMed(d.medication, dose.medication));
      const day = startOfDay(dose.takenAt);
      let g = out[out.length - 1];
      if (!g || g.day !== day) out.push(g = { day, items: [] });
      g.items.push({ dose, gap: prev ? dose.takenAt - prev.takenAt : null });
    });
    return out;
  }, [doses, shown]);

  // Distinct medication names, newest first, for the Medication field's suggestions.
  const medNames = useMemo(() => {
    const seen = new Set<string>(), out: string[] = [];
    for (const d of doses ?? []) {
      const key = d.medication.trim().toLowerCase();
      if (key && !seen.has(key)) { seen.add(key); out.push(d.medication.trim()); }
    }
    return out;
  }, [doses]);

  // Prefill the amount from the last dose of the typed medication, unless the user typed an amount.
  const lastAmount = doses?.find(d => sameMed(d.medication, medication))?.amount ?? '';
  useEffect(() => {
    if (autoAmount === null || autoAmount === lastAmount) return;
    setAmount(lastAmount);
    setAutoAmount(lastAmount);
  }, [lastAmount, autoAmount]);

  const insert = (saved: Dose) => setDoses(list => [saved, ...(list ?? []).filter(dose => dose.id !== saved.id)]
    .sort((a, b) => b.takenAt - a.takenAt || b.id - a.id));

  async function post(entry: Omit<Dose, 'id'>) {
    const saved = await api<Dose>(DOSES, entry);
    insert(saved);
    setNow(Date.now());
    return saved;
  }

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (blocked) return;
    setSaveError('');
    const local = takenAt || localMinute(new Date());
    const timestamp = takenAt ? new Date(local).getTime() : Date.now();
    if (!Number.isFinite(timestamp) || (takenAt && localMinute(new Date(timestamp)) !== local) || timestamp > Date.now()) {
      setSaveError('Enter a valid time at or before now.');
      return;
    }
    setBusy(true);
    try {
      const saved = await post({ medication: medication.trim(), amount: amount.trim(), takenAt: timestamp });
      setAutoAmount(''); // the effect refills the amount from this dose
      setTakenAt('');
      showToast(`Logged ${doseLabel(saved)} · ${clock.format(saved.takenAt)}`, { action: { label: 'Undo', run: () => void drop(saved, false) } });
    } catch (err) {
      if (!takenAt) setTakenAt(local); // Keep the submitted time for a retry.
      setSaveError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  /** Removes a dose entry; `ask` confirms first (Undo of a fresh entry doesn't). */
  async function drop(dose: Dose, ask: boolean) {
    setBusy(true);
    setSaveError('');
    try {
      if (ask && !await confirmDialog({
        title: 'Remove this dose entry?',
        body: <>{doseLabel(dose)} · <DoseTime value={dose.takenAt} /></>,
        ok: 'Remove',
        danger: true,
      })) return;
      await api(`${DOSES}/${dose.id}/remove`, {});
      setDoses(list => {
        const next = list?.filter(entry => entry.id !== dose.id) ?? null;
        if (!next?.length) setEditingHistory(false);
        return next;
      });
      if (ask) showToast('Dose entry removed', { action: { label: 'Undo', run: () => void restore(dose) } });
      else showToast('Dose entry removed');
    } catch (err) {
      showToast('Could not remove the dose entry: ' + (err as Error).message, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  }

  async function restore(dose: Dose) {
    setBusy(true);
    try {
      await post({ medication: dose.medication, amount: dose.amount, takenAt: dose.takenAt });
      showToast('Dose entry restored');
    } catch (err) {
      showToast('Could not restore the dose entry: ' + (err as Error).message, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  }

  const initialLoading = !doses && !loadError;
  const total = doses?.length ?? 0;

  return (
    <section className="meds meds-page" aria-labelledby="meds-title" aria-busy={loading}>
      <header className="meds-header">
        <h1 id="meds-title">Meds</h1>
        <IconButton label={loading ? 'Refreshing…' : 'Refresh'} className={'meds-refresh' + (loading ? ' spin' : '')} disabled={busy}
          onClick={() => setRefresh(n => n + 1)}>↻</IconButton>
      </header>
      <div className="meds-content">
        {loadError && (
          <div className="meds-banner" role="alert">
            <span>Couldn't load the dose history. {loadError}</span>
            <button type="button" onClick={() => setRefresh(n => n + 1)} disabled={loading}>Try again</button>
          </div>
        )}

        <section className={'meds-card meds-hero' + (doses && !latest ? ' is-empty' : '')} aria-labelledby="meds-last">
          <div className="meds-hero-main">
            <h2 id="meds-last" className="meds-eyebrow">{latest ? `Last dose · ${latest.medication}` : 'Last dose'}</h2>
            {initialLoading && <><div className="meds-skel meds-skel-big" /><div className="meds-skel" /></>}
            {latest && <>
              <p className="meds-big"><span>{span(elapsed)}</span> ago</p>
              <p className="meds-sub"><DoseTime value={latest.takenAt}>{whenLabel(latest.takenAt, now)}</DoseTime>{latest.amount && <> · {latest.amount}</>}</p>
            </>}
            {!doses && loadError && <p className="meds-sub">Not available until the history loads.</p>}
            {!latest && doses && <p className="meds-sub">No doses logged yet. Once you log one, the time since your last dose shows here.</p>}
          </div>
        </section>

        <section className="meds-card" aria-labelledby="meds-log">
          <h2 id="meds-log">Log a dose</h2>
          {recent.length > 0 && (
            <div className="meds-quick" role="group" aria-label="Fill in from a recent dose">
              {recent.map(d => {
                const on = sameMed(d.medication, medication) && d.amount.trim().toLowerCase() === amount.trim().toLowerCase();
                return <button key={d.id} type="button" className="meds-chip" aria-pressed={on} disabled={blocked}
                  onClick={() => { setMedication(d.medication); setAmount(d.amount); setAutoAmount(null); }}>{doseLabel(d)}</button>;
              })}
            </div>
          )}
          <form onSubmit={save}>
            <fieldset className="meds-form" disabled={blocked}>
              <label className="meds-field">Medication
                <input value={medication} onChange={e => { setMedication(e.target.value); if (autoAmount !== null || !amount) setAutoAmount(amount); }}
                  maxLength={80} required autoComplete="off" list="meds-names" placeholder="e.g. Ibuprofen" />
                <datalist id="meds-names">{medNames.map(n => <option key={n} value={n} />)}</datalist>
              </label>
              <label className="meds-field"><span>Amount <span className="meds-opt">(optional)</span></span>
                <input value={amount} onChange={e => { setAmount(e.target.value); setAutoAmount(null); }} maxLength={60} placeholder="e.g. 200 mg" autoComplete="off" />
              </label>
              <div className="meds-field">
                <span id="meds-when">Taken</span>
                <div className="meds-seg" role="group" aria-labelledby="meds-when">
                  <button type="button" aria-pressed={!takenAt} onClick={() => setTakenAt('')}>Now</button>
                  <button type="button" aria-pressed={!!takenAt} onClick={() => { if (!takenAt) setTakenAt(localMinute(new Date())); }}>Earlier…</button>
                </div>
              </div>
              {takenAt && (
                <label className="meds-field meds-when">Date and time taken
                  <input type="datetime-local" value={takenAt} max={localMinute(new Date(now + 60000))} onChange={e => setTakenAt(e.target.value)} required />
                </label>
              )}
              <button className="primary meds-submit" type="submit">{busy ? 'Saving…' : 'Log dose'}</button>
            </fieldset>
          </form>
          {saveError && <p className="meds-error" role="alert">{saveError}</p>}
        </section>

        <section className="meds-card" aria-labelledby="meds-history">
          <div className="meds-history-heading">
            <h2 id="meds-history">History {total > 0 && <span className="meds-count">{total}</span>}</h2>
            {total > 0 && <button type="button" className="meds-link" aria-pressed={editingHistory} onClick={() => setEditingHistory(!editingHistory)}>{editingHistory ? 'Done' : 'Edit'}</button>}
          </div>
          {initialLoading && <div className="meds-skel-list">{[0, 1, 2].map(i => <div key={i} className="meds-skel" />)}</div>}
          {doses?.length === 0 && <p className="meds-empty">No doses logged yet. Doses you log appear here, newest first.</p>}
          {groups.map(g => (
            <div key={g.day} className="meds-day">
              <h3>{dayLabel(g.day, now)}</h3>
              <ul className="meds-history">
                {g.items.map(({ dose, gap }) => (
                  <li key={dose.id}>
                    <DoseTime value={dose.takenAt}>{clock.format(dose.takenAt)}</DoseTime>
                    <span className="meds-h-what"><strong>{dose.medication}</strong>{dose.amount && <span className="meds-h-amt">{dose.amount}</span>}</span>
                    {gap !== null && <span className="meds-h-gap" title={`Time since the previous ${dose.medication} dose`}>+{span(gap)}</span>}
                    {editingHistory && <button type="button" className="meds-remove" disabled={blocked} aria-label={`Remove ${dose.medication} dose from ${dateTime.format(dose.takenAt)}`}
                      onClick={() => void drop(dose, true)}>Remove</button>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
          {total > shown && <button type="button" className="meds-more" onClick={() => setShown(n => n + HISTORY_PAGE)}>Show older ({total - shown})</button>}
        </section>
      </div>
    </section>
  );
}
