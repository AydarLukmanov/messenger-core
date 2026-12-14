// Usage view: Claude / Codex plan limits and when they reset (web_agent_usage.go); DeepSeek tokens and cost
// of the calls Messenger made (projects/deepseek.go).
import { useEffect, useState } from 'react';
import { SubscriptionLinks } from './SubscriptionLinks';
import './subscriptions.css';
import { api } from '../core/api';
import { pluginUsageSections } from '../core/plugins';
import '../css/meds.css';

type Report = {
  rows: { title: string; window: { usedPercent: number; resetsAt?: string } }[] | null;
  updatedAt?: string;
  problem?: string;
};
const providers = { codex: 'Codex', antigravity: 'Google Antigravity (agy)', claude: 'Anthropic Claude Code' };

type DSTotals = { calls: number; input: number; cached: number; output: number; usd: number };
type DSReport = { configured: boolean; model: string; today: DSTotals; month: DSTotals; last30: DSTotals; all: DSTotals;
  since?: string; monthlyEstimate: number; balance?: string; problem?: string };
const tok = (n: number) => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n);
const usd = (n: number) => '$' + (n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2));

function DeepSeekUsage({ visible, refresh }: { visible: boolean; refresh: number }) {
  const [r, setR] = useState<DSReport>();
  const [problem, setProblem] = useState('');
  useEffect(() => {
    if (!visible) return;
    let active = true;
    api<DSReport>('/api/deepseek/usage').then(d => { if (active) { setR(d); setProblem(''); } },
      () => { if (active) setProblem('Could not reach Messenger.'); });
    return () => { active = false; };
  }, [visible, refresh]);
  const row = (label: string, t: DSTotals) => <li key={label}><div>{label}
    <time>{t.calls} {t.calls === 1 ? 'call' : 'calls'} · {tok(t.input)} in{t.cached ? ' (' + tok(t.cached) + ' cached)' : ''} · {tok(t.output)} out</time>
  </div><strong>{usd(t.usd)}</strong></li>;
  return <section className="meds-card">
    <h2>DeepSeek API</h2>
    <SubscriptionLinks service="deepseek" />
    {problem && <p role="status">{problem}</p>}
    {!r && !problem && <p role="status">Counting…</p>}
    {r && !r.configured && <p role="status">No DEEPSEEK_API_KEY in ~/.messenger/.env.</p>}
    {r && <>
      <p><span className="meds-value">{usd(r.monthlyEstimate)}</span> / month at the current pace{r.balance ? ' · balance ' + r.balance : ''}</p>
      {r.problem && <p role="status">{r.problem}</p>}
      <ul className="meds-history">{row('Today', r.today)}{row('This month', r.month)}{row('Last 30 days', r.last30)}{row('All time', r.all)}</ul>
      <small>Model {r.model}. Used for sorting out dictated tasks; cost is estimated from the token counts at DeepSeek's list prices.</small>
    </>}
  </section>;
}

function AgentQuota({ id, visible, refresh }: { id: keyof typeof providers; visible: boolean; refresh: number }) {
  const [report, setReport] = useState<Report>();
  useEffect(() => {
    if (!visible) return;
    let active = true;
    let timer: number;
    async function load() {
      try {
        const data = await api<Report>('/api/usage/' + id);
        if (active) setReport(data);
      } catch {
        if (active) setReport(old => ({ ...old, rows: old?.rows ?? null, problem: 'Could not reach Messenger.' }));
      } finally {
        if (active) timer = window.setTimeout(load, 60000);
      }
    }
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [visible, refresh, id]);
  return <section className="meds-card">
    <h2>{providers[id]}</h2>
    <SubscriptionLinks service={id} />
    {!report && <p role="status">Checking limits…</p>}
    {report?.problem && <p role="status">{report.problem}</p>}
    <ul className="meds-history">{report?.rows?.map(({ title, window }, i) => {
      const left = Math.max(0, Math.min(100, 100 - window.usedPercent));
      return <li key={i}><div>{title}
        {window.resetsAt && <time dateTime={window.resetsAt}>Resets {new Date(window.resetsAt).toLocaleString()}</time>}
      </div><strong>{Number(left.toFixed(1))}% left</strong></li>;
    })}</ul>
    {report?.updatedAt && <small>Last updated {new Date(report.updatedAt).toLocaleString()}</small>}
  </section>;
}

export function Usage({ visible }: { visible: boolean }) {
  const [refresh, setRefresh] = useState(0);
  return <section className="meds">
    <header className="meds-header"><h1>Subscriptions</h1><button onClick={() => setRefresh(n => n + 1)}>Refresh</button></header>
    <div className="meds-content">
      <small>Available tools depend on the plan and region of the account you open.</small>
      <section className="meds-card"><h2>Google AI</h2><SubscriptionLinks service="google" /></section>
      <section className="meds-card"><h2>ChatGPT</h2><SubscriptionLinks service="chatgpt" /></section>
      <section className="meds-card"><h2>Cloud points and credits</h2><SubscriptionLinks service="credits" /></section>
      {pluginUsageSections().map((Section, i) => <Section key={i} visible={visible} refresh={refresh} />)}
      <DeepSeekUsage visible={visible} refresh={refresh} />
      {(Object.keys(providers) as (keyof typeof providers)[]).map(id =>
      <AgentQuota key={id} id={id} visible={visible} refresh={refresh} />)}</div>
  </section>;
}
