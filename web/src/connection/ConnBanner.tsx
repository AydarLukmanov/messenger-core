import { useEffect, useState } from 'react';
import { retryNow, useConn } from './connection';
import { onOutboxCount, outboxCount } from './outbox';
import './connection.css';

const GRACE = 1500; // a blip (a server restart) shorter than this shows nothing
const BACK = 2500; // how long "Back online" stays

/** A bar on top of the page while the server can't be reached (live updates stopped), then "Back online". */
export function ConnBanner() {
  const { state, since, retryAt, back } = useConn();
  const [queued, setQueued] = useState(outboxCount);
  const [, tick] = useState(0);
  useEffect(() => onOutboxCount(setQueued), []);
  const down = state === 'down' || state === 'offline' || (state === 'connecting' && Date.now() - since > 4000);
  const showBack = state === 'online' && back > 0 && Date.now() - back < BACK;
  // re-render each second: the countdown, the end of the grace period, hiding "Back online"
  useEffect(() => {
    if (!down && !showBack && state !== 'connecting') return;
    const t = setInterval(() => tick(n => n + 1), 1000);
    return () => clearInterval(t);
  }, [down, showBack, state]);

  const waiting = queued > 0 ? ` · ${queued} message${queued > 1 ? 's' : ''} waiting to send` : '';
  if (showBack) return <div id="connbar" className="ok" role="status">✓ Back online{queued ? ' · sending waiting messages…' : ' · caught up'}</div>;
  if (!down || Date.now() - since < GRACE) return null;
  const secs = retryAt ? Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)) : 0;
  const text = state === 'offline'
    ? "You're offline. Messages you send now are sent when the network is back."
    : 'No connection to the server. ' + (retryAt ? `Reconnecting in ${secs}s…` : 'Reconnecting…');
  return (
    <div id="connbar" className={state === 'offline' ? 'off' : 'down'} role="alert">
      <span>{state === 'offline' ? '📴' : '⚠'} {text}{waiting}</span>
      {state !== 'offline' && retryAt > 0 && <button type="button" onClick={retryNow}>Retry now</button>}
    </div>
  );
}
