import { Linked, hasWebLink } from './Linked';
import { useEffect, useRef, useState } from 'react';
import { api, chatURL } from '../core/api';
import type { Message } from '../core/types';
import './chatnav.css';

// Telegram polls in a chat: question, answers with their results, voting (web_chatnav.go, telegram_chatnav.go).
// The stored text of a poll is "📊 Poll: <question>"; the live poll is loaded when it scrolls into view.

interface PollOption { text: string; voters: number; chosen?: boolean; correct?: boolean }
interface PollInfo {
  question: string;
  options: PollOption[];
  total: number;
  closed?: boolean;
  multiple?: boolean;
  quiz?: boolean;
  public?: boolean;
  voted?: boolean;
  results?: boolean;
  noRevote?: boolean;
  solution?: string;
}

/** The poll card for a Telegram poll message, or null for any other message. */
export function pollCard(m: Message): React.ReactNode | null {
  if (m.media || !/^tg\d*:/.test(m.chatId) || !m.text.startsWith('📊 Poll') || m.id.startsWith('pending-')) return null;
  return <PollCard m={m} />;
}

const pollURL = (m: Message) => chatURL(m.chatId, '/messages/' + encodeURIComponent(m.id) + '/poll');

function PollCard({ m }: { m: Message }) {
  const [poll, setPoll] = useState<PollInfo | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState<number[]>([]);
  const ref = useRef<HTMLDivElement>(null);
  const load = () => api<PollInfo>(pollURL(m)).then(p => { setPoll(p); setErr(''); }, e => setErr((e as Error).message));
  useEffect(() => { // load once it is on screen
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) { io.disconnect(); load(); } });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const vote = (options: number[]) => {
    setBusy(true);
    api<PollInfo>(pollURL(m), { options }).then(p => { setPoll(p); setPick([]); setErr(''); }, e => setErr((e as Error).message)).finally(() => setBusy(false));
  };
  const question = poll?.question || m.text.replace(/^📊 Poll:?\s*/u, '') || 'Poll';
  const showResults = !!poll && (poll.voted || poll.closed) ;
  const kind = !poll ? 'Poll' : [poll.closed ? 'Closed' : '', poll.quiz ? 'Quiz' : poll.public ? 'Public poll' : 'Anonymous poll',
    poll.multiple ? 'multiple answers' : ''].filter(Boolean).join(' · ');
  return (
    <div className="pl-card" ref={ref} onClick={e => e.stopPropagation()}>
      <div className="pl-q">📊 <Linked text={question} /></div>
      <div className="pl-kind">{kind}</div>
      {!poll && !err && <div className="pl-note">Loading poll…</div>}
      {poll && (
        <div className="pl-opts" role={showResults ? 'list' : 'group'}>
          {poll.options.map((o, i) => {
            const pct = poll.total > 0 ? Math.round((o.voters / poll.total) * 100) : 0;
            if (showResults) {
              return (
                <div key={i} role="listitem" className={'pl-res' + (o.chosen ? ' chosen' : '') + (o.correct ? ' correct' : '')}
                  title={poll.results ? o.voters + (o.voters === 1 ? ' vote' : ' votes') : undefined}>
                  <span className="pl-pct">{poll.results ? pct + '%' : ''}</span>
                  <span className="pl-txt"><Linked text={o.text} />{o.chosen && <span className="pl-mine" aria-label="your vote"> ✓</span>}{o.correct && poll.quiz && <span aria-label="correct answer"> ✔</span>}</span>
                  {poll.results && <span className="pl-bar" style={{ width: pct + '%' }} />}
                </div>
              );
            }
            if (poll.multiple) {
              const on = pick.includes(i);
              return (
                <label key={i} className={'pl-opt' + (on ? ' on' : '')}>
                  <input type="checkbox" checked={on} disabled={busy} onChange={() => setPick(p => (on ? p.filter(x => x !== i) : [...p, i]))} />
                  <span><Linked text={o.text} /></span>
                </label>
              );
            }
            if (hasWebLink(o.text)) return (
              <div key={i} className="pl-opt">
                <button type="button" disabled={busy} aria-label={'Vote for ' + o.text} onClick={() => vote([i])}>Vote</button>
                <span><Linked text={o.text} /></span>
              </div>
            );
            return <button key={i} type="button" className="pl-opt" disabled={busy} onClick={() => vote([i])}>{o.text}</button>;
          })}
        </div>
      )}
      {poll?.solution && showResults && <div className="pl-note">💡 <Linked text={poll.solution} /></div>}
      {err && <div className="pl-err">⚠ {err} <button type="button" onClick={() => { setErr(''); load(); }}>Retry</button></div>}
      {poll && (
        <div className="pl-foot">
          <span>{poll.total === 1 ? '1 vote' : poll.total + ' votes'}</span>
          {!showResults && poll.multiple && <button type="button" className="primary" disabled={busy || !pick.length} onClick={() => vote(pick)}>Vote</button>}
          {poll.voted && !poll.closed && !poll.noRevote && <button type="button" disabled={busy} onClick={() => vote([])} title="Take your vote back">Retract vote</button>}
          <button type="button" className="pl-refresh" disabled={busy} title="Refresh results" aria-label="Refresh results" onClick={load}>⟳</button>
        </div>
      )}
    </div>
  );
}
