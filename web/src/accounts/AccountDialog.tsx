// Account dialog: add an account, generic plugin-described login/settings cards, and remove account.
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, SESSION } from '../core/api';
import { onEscape } from '../core/escLayers';
import { netInfo, netName } from '../core/nets';
import { errToast, getState, loadStatus, setState, toast, useStore } from '../core/store';
import type { Account, Card, CardPart, Network } from '../core/types';
import { acctName, multi, stateLabel } from '../core/util';
import { confirmDialog } from '../ui';
import './accounts.css';

const cardKey = (a: Account) => a.id + ':' + a.state + ':' + (a.error || '');

function pickCard(a: Account, force: boolean): Card | null {
  if (force) {
    if (a.infoCard) return a.infoCard;
    if (a.card) return a.card;
    const info = a.error || (a.state === 'connected' ? 'Connected.' : stateLabel(a));
    return { parts: [{ kind: a.error ? 'error' : 'text', text: info }] };
  }
  return a.card?.prompt ? a.card : null;
}

/** The modal: "Add account", the account the user opened, or the first account that needs a login step. */
export function AccountDialog() {
  const accounts = useStore(s => s.accounts), dialog = useStore(s => s.dialog), dismissed = useStore(s => s.dismissed);
  let node: ReactNode = null;
  if (dialog?.kind === 'add') node = <AddCard />;
  else {
    const pinned = dialog && accounts.find(a => a.id === dialog.id);
    const a = pinned || accounts.find(x => pickCard(x, false) && !dismissed.has(cardKey(x)));
    const spec = a && pickCard(a, !!pinned);
    if (a && spec) node = <AccountCard key={cardKey(a)} a={a} card={spec} accounts={accounts} />;
  }
  return <div id="modal" className={node ? 'show' : ''} onClick={e => { if (e.target === e.currentTarget) backdropClose?.(); }}>{node}</div>;
}

const close = () => setState({ dialog: null });

/** What Escape and a backdrop click do while a card is shown. */
let backdropClose: (() => void) | null = null;
function useCloseKeys(fn: () => void, backdrop = true) {
  const esc = useRef(fn);
  esc.current = fn;
  useEffect(() => onEscape(() => esc.current()), []);
  useEffect(() => {
    backdropClose = backdrop ? fn : null;
    return () => { backdropClose = null; };
  }, [fn, backdrop]);
}

const onLocalHost = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);

/** Renders plain text with inline [links](https://...) and **bold** spans. */
function RichText({ text }: { text: string }) {
  const tokens: ReactNode[] = [];
  const re = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|\*\*([^*]+)\*\*/g;
  let last = 0, m: RegExpExecArray | null, k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) tokens.push(text.slice(last, m.index));
    if (m[1] && m[2]) {
      tokens.push(<a key={k++} href={m[2]} target="_blank" rel="noopener noreferrer">{m[1]}</a>);
    } else if (m[3]) {
      tokens.push(<b key={k++}>{m[3]}</b>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) tokens.push(text.slice(last));
  return <>{tokens}</>;
}

function AddCard() {
  const accounts = useStore(s => s.accounts);
  const networks = useStore(s => s.networks);
  const [busy, setBusy] = useState<Network | null>(null);
  useCloseKeys(close);
  const add = async (network: Network) => {
    setBusy(network);
    try {
      const { id } = await api<{ id: string }>('/api/accounts', { network });
      await loadStatus();
      setState({ dialog: { kind: 'account', id } });
    } catch (e) { errToast('Could not add account: ')(e); setBusy(null); }
  };
  const available = networks.filter(n => !n.single || !accounts.some(a => a.network === n.id));
  return (
    <div className="card" role="dialog" aria-modal="true" aria-labelledby="acct-title">
      <h3 id="acct-title">Add account</h3>
      <p>Connect another account. Its chats show up next to the others.</p>
      {available.length === 0 && <p className="acct-hint">No network plugins are installed in this build.</p>}
      {available.map((n, i) => (
        <button key={n.id} className="acct-net" disabled={!!busy} autoFocus={i === 0} onClick={() => add(n.id)}>
          <b>{busy === n.id ? 'Adding ' + n.name + '…' : n.name}</b>
          {n.how && <small>{n.how}</small>}
        </button>
      ))}
      <button className="dismiss" onClick={close}>Cancel</button>
    </div>
  );
}

const formStyle = { display: 'flex', flexDirection: 'column' as const, gap: 8, marginTop: 10 };

function AccountCard({ a, card, accounts }: { a: Account; card: Card; accounts: Account[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [actionErr, setActionErr] = useState('');
  const [qrTick, setQrTick] = useState(() => Date.now());
  const qr = useMemo(() => `/api/accounts/${encodeURIComponent(a.id)}/qr.png?t=${qrTick}`, [a.id, qrTick]);

  // Refresh QR code periodically while shown.
  const hasQR = card.parts.some(p => p.kind === 'qr');
  useEffect(() => {
    if (!hasQR) return;
    const t = setInterval(() => setQrTick(Date.now()), 5000);
    return () => clearInterval(t);
  }, [hasQR]);

  const dismiss = () => {
    const next = new Set(getState().dismissed);
    next.add(cardKey(a));
    setState({ dialog: null, dismissed: next });
  };
  useCloseKeys(dismiss, !card.sticky);

  const label = acctName(accounts, a) || netName(a.network);
  const heading = card.title
    ? (multi(accounts, a.network) || a.label ? `${card.title} (${a.label || a.id})` : card.title)
    : label;

  const runAction = async (part: CardPart, values?: Record<string, string>) => {
    if (part.url) {
      location.href = part.url;
      return;
    }
    if (!part.action) return;
    if (part.confirm) {
      const sub = (s?: string) => (s || '').replace(/\{account\}/g, label);
      const ok = await confirmDialog({
        title: sub(part.confirm.title),
        body: sub(part.confirm.body),
        ok: part.confirm.ok || part.text || 'Continue',
        danger: part.confirm.danger,
      });
      if (!ok) return;
    }
    setBusy(part.action);
    setActionErr('');
    try {
      const res = await api<{ url?: string; close?: boolean }>(`/api/accounts/${encodeURIComponent(a.id)}/action/${encodeURIComponent(part.action)}`, values ?? {});
      if (res?.url) {
        location.href = res.url;
        return;
      }
      await loadStatus();
      if (res?.close || part.then === 'close') close();
      else setBusy(null);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setActionErr(msg);
      errToast()(e);
      setBusy(null);
    }
  };

  const toggleSetting = async (setting: string, value: boolean) => {
    setBusy('setting:' + setting);
    try {
      await api(`/api/accounts/${encodeURIComponent(a.id)}/settings`, { [setting]: value });
      await loadStatus();
    } catch (e) { errToast()(e); }
    setBusy(null);
  };

  const remove = async () => {
    const removes = netInfo(a.network)?.removes;
    const body = `${removes ? removes + ' and ' : 'This '}deletes its local chats and messages from this app.`;
    if (!await confirmDialog({ title: `Remove ${label}?`, body, ok: 'Remove account', danger: true })) return;
    setRemoving(true);
    try {
      const r = await fetch(`/api/accounts/${encodeURIComponent(a.id)}`, { method: 'DELETE', headers: { 'X-Session': SESSION } });
      if (!r.ok) throw new Error((await r.text()).trim() || r.statusText);
      await loadStatus();
      toast('Removed ' + label);
      close();
    } catch (e) { errToast('Remove account: ')(e); setRemoving(false); }
  };

  const renderPart = (p: CardPart, idx: number): ReactNode => {
    switch (p.kind) {
      case 'text':
        return <p key={idx}><RichText text={p.text || ''} /></p>;
      case 'error':
        return <div key={idx} className="err"><RichText text={p.text || ''} /></div>;
      case 'hint':
        return <small key={idx} className="acct-hint"><RichText text={p.text || ''} /></small>;
      case 'warn':
        return <p key={idx} className="acct-warn"><RichText text={p.text || ''} /></p>;
      case 'localOnly':
        return onLocalHost ? null : <p key={idx} className="acct-warn"><RichText text={p.text || ''} /></p>;
      case 'steps':
        return (
          <ol key={idx} className="steps">
            {(p.items || []).map((item, j) => <li key={j}><RichText text={item} /></li>)}
          </ol>
        );
      case 'qr':
        return <img key={idx} src={qr} alt={p.alt || 'Login QR code'} />;
      case 'button': {
        const isBusy = busy === p.action;
        return (
          <button key={idx} type="button" className={p.primary ? 'primary' : undefined} disabled={!!busy}
            onClick={() => void runAction(p)}>
            {isBusy ? (p.busy || 'Working…') : (p.text || 'Continue')}
          </button>
        );
      }
      case 'form': {
        const isBusy = busy === p.action;
        const onSubmit = (e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          const data = Object.fromEntries(
            Array.from(new FormData(e.currentTarget).entries()).map(([k, v]) => [k, String(v)]),
          );
          void runAction(p, data);
        };
        return (
          <form key={idx} style={formStyle} onSubmit={onSubmit}>
            {(p.fields || []).map(f => (
              <input key={f.name} name={f.name} type={f.type || 'text'} placeholder={f.placeholder}
                aria-label={f.label || f.placeholder || f.name} autoComplete={f.autoComplete}
                inputMode={f.inputMode as React.HTMLAttributes<HTMLInputElement>['inputMode']}
                required={f.required} autoFocus={f.autoFocus} />
            ))}
            <button type="submit" className={p.primary ? 'primary' : undefined} disabled={!!busy}>
              {isBusy ? (p.busy || 'Working…') : (p.submit || 'Submit')}
            </button>
          </form>
        );
      }
      case 'toggle': {
        const setting = p.setting || '';
        return (
          <label key={idx} className="opt">
            <input type="checkbox" checked={!!p.value} disabled={!!busy}
              onChange={e => void toggleSetting(setting, e.target.checked)} />
            <span>
              <b>{p.text}</b>
              {p.hint && <small>{p.hint}</small>}
            </span>
          </label>
        );
      }
      case 'details':
        return (
          <details key={idx} style={{ textAlign: 'left' }}>
            <summary style={{ cursor: 'pointer', color: 'var(--muted)', fontSize: 13 }}>{p.text}</summary>
            {(p.parts || []).map((sub, j) => <Fragment key={j}>{renderPart(sub, j)}</Fragment>)}
          </details>
        );
      default:
        return null;
    }
  };

  return (
    <div className={'card' + (card.wide ? ' wide' : '')} role="dialog" aria-modal="true" aria-labelledby="acct-title">
      <h3 id="acct-title">{heading}</h3>
      {card.parts.map(renderPart)}
      {actionErr && <div className="err">{actionErr}</div>}
      <button className="danger" disabled={removing} onClick={() => void remove()}>{removing ? 'Removing…' : 'Remove account'}</button>
      <button className="dismiss" onClick={dismiss}>Close</button>
    </div>
  );
}
