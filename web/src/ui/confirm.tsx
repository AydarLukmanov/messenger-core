import { useState } from 'react';
import { create } from 'zustand';
import { Dialog } from './Dialog';

// confirmDialog() and promptDialog(): in-app replacements for the browser's confirm() and prompt(), as promises.
// <DialogHost /> (rendered once, in App) shows them.

export interface ConfirmOpts {
  title: string;
  /** Explanation under the title; a string keeps its line breaks. */
  body?: React.ReactNode;
  /** The confirming button (default "OK"). */
  ok?: string;
  cancel?: string;
  /** Destructive: a red button, and Cancel has the focus so Enter doesn't destroy anything. */
  danger?: boolean;
}
export interface PromptOpts extends ConfirmOpts {
  label?: string;
  placeholder?: string;
  initial?: string;
  /** An error to show for this value, or '' when it is fine. Default: it must not be empty. */
  validate?: (v: string) => string;
}

type Req = { id: number } & (
  | { kind: 'confirm'; o: ConfirmOpts; done: (v: boolean) => void }
  | { kind: 'prompt'; o: PromptOpts; done: (v: string | null) => void });

const useQ = create<{ list: Req[] }>(() => ({ list: [] }));
let seq = 0;
const finish = (id: number) => useQ.setState(s => ({ list: s.list.filter(r => r.id !== id) }));

/** Asks a yes/no question in a dialog. Resolves true when confirmed; false on Cancel, Esc or a click outside. */
export function confirmDialog(o: ConfirmOpts): Promise<boolean> {
  return new Promise(resolve => {
    const id = ++seq;
    useQ.setState(s => ({ list: [...s.list, { id, kind: 'confirm', o, done: v => { finish(id); resolve(v); } }] }));
  });
}

/** Asks for a line of text in a dialog. Resolves the trimmed text, or null when cancelled. */
export function promptDialog(o: PromptOpts): Promise<string | null> {
  return new Promise(resolve => {
    const id = ++seq;
    useQ.setState(s => ({ list: [...s.list, { id, kind: 'prompt', o, done: v => { finish(id); resolve(v); } }] }));
  });
}

export function DialogHost() {
  const list = useQ(s => s.list);
  return <>{list.map(r => (r.kind === 'confirm'
    ? <Confirm key={r.id} o={r.o} done={r.done} />
    : <Prompt key={r.id} o={r.o} done={r.done} />))}</>;
}

const Body = ({ body }: { body?: React.ReactNode }) =>
  body == null ? null : typeof body === 'string' ? <p className="ui-text">{body}</p> : <div className="ui-text">{body}</div>;

function Confirm({ o, done }: { o: ConfirmOpts; done: (v: boolean) => void }) {
  return (
    <Dialog title={o.title} onClose={() => done(false)} initialFocus={o.danger ? '.ui-cancel' : '.ui-ok'}>
      <Body body={o.body} />
      <div className="ui-actions">
        <button type="button" className="ui-cancel" onClick={() => done(false)}>{o.cancel || 'Cancel'}</button>
        <button type="button" className={'ui-ok ' + (o.danger ? 'ui-danger' : 'primary')} onClick={() => done(true)}>{o.ok || 'OK'}</button>
      </div>
    </Dialog>
  );
}

function Prompt({ o, done }: { o: PromptOpts; done: (v: string | null) => void }) {
  const [v, setV] = useState(o.initial ?? '');
  const [touched, setTouched] = useState(false);
  const err = (o.validate ?? (x => (x.trim() ? '' : ' ')))(v);
  return (
    <Dialog title={o.title} onClose={() => done(null)} closeOnBackdrop={false}>
      <form className="ui-form" onSubmit={e => { e.preventDefault(); setTouched(true); if (!err) done(v.trim()); }}>
        <Body body={o.body} />
        <input autoFocus value={v} placeholder={o.placeholder} aria-label={o.label || o.title} aria-invalid={touched && !!err.trim()}
          onChange={e => setV(e.target.value)} onFocus={e => e.currentTarget.select()} />
        {touched && err.trim() && <p className="ui-err" role="alert">{err}</p>}
        <div className="ui-actions">
          <button type="button" className="ui-cancel" onClick={() => done(null)}>{o.cancel || 'Cancel'}</button>
          <button type="submit" className={'ui-ok ' + (o.danger ? 'ui-danger' : 'primary')} disabled={!!err}>{o.ok || 'OK'}</button>
        </div>
      </form>
    </Dialog>
  );
}
