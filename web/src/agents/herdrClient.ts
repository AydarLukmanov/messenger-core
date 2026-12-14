// herdr-core (hc, the engine of Herdr.app) client for the Agents view: the Go server relays to its socket
// (agent_herdr.go). API: `hc schema`; wire format and events: schema/README.md in github.com/herdrdev/herdr-core.

import { SESSION } from '../core/api';

export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'unknown';
/** One OSC 7501 status record: the program's own words. */
export interface HStatus { state: string; app?: string; msg?: string; title?: string; kind?: string | null; progress?: number | null }
export interface HForeground { pid: number; name: string; argv: string[]; cwd: string }
export interface HTerminal {
  address: string; // t7 here, machine/t7 on an added machine
  name?: string | null; title?: string; argv: string[]; cwd: string; cols: number; rows: number;
  state: 'live' | 'finished'; status?: HStatus | null; status_ms?: number | null; turn?: number; reported?: boolean;
  labels: Record<string, string>; foreground?: HForeground | null; template?: string | null;
  created_ms: number; finished_ms?: number | null; exit_code?: number | null; reason?: string | null; keep?: boolean;
}
export interface HMachine { name: string; host: string; target: string; state: string; why?: string | null; since_ms?: number | null; version: string }
export interface HList { terminals: HTerminal[]; machines: HMachine[]; hidden_finished: number }
export interface HTemplate { name: string; description: string; command: string; error?: string | null }
/** One herdr-core notification (see /api/herdr/events). */
export interface HEvent { seq: number; type: string; terminal?: string; machine?: string; data: any } // eslint-disable-line @typescript-eslint/no-explicit-any

export class HerdrError extends Error { constructor(public code: string, message: string) { super(message); } }

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Messenger': '1', 'X-Session': SESSION }, body: JSON.stringify(body) });
  if (r.status === 401) { location.replace('/login'); throw new HerdrError('unauthorized', 'Unauthorized'); }
  if (!r.ok) throw new HerdrError('http', (await r.text()).trim() || r.statusText);
  return r.json();
}

/** One herdr-core API call (allowed methods: herdrMethods in agent_herdr.go). */
export async function herdr<T = unknown>(method: string, params: object = {}): Promise<T> {
  const j = await post<{ result?: T; error?: { code: string; message: string } }>('/api/herdr/call', { method, params });
  if (j.error) throw new HerdrError(j.error.code, j.error.message);
  return j.result as T;
}

export const list = () => herdr<HList>('terminal.list');
export const machines = () => herdr<{ machines: HMachine[] }>('machine.list').then(r => r.machines);
export const templates = () => herdr<{ templates: HTemplate[] }>('templates.list').then(r => r.templates);

export interface OpenAgentReq {
  agent: string;
  sessionId: string;
  cwd?: string;
  machine?: string;
  terminal?: string;
  lastTs?: number;
  where?: string;
  /** pm task this chat works on: the resumed terminal is recorded as its run */
  task?: number;
  /** Claude Code: start with --chrome for browser access */
  chrome?: boolean;
}
export interface OpenAgentRes {
  address: string;
  resumed: boolean;
  existing?: boolean;
  ttlSec?: number;
  error?: { code: string; message: string };
}

/** Open an agent chat by session ID: jumps to the live terminal if still running, else auto-launches an ephemeral one. */
export async function openAgentSession(req: OpenAgentReq): Promise<OpenAgentRes> {
  const j = await post<OpenAgentRes>('/api/herdr/open', req);
  if (j.error) throw new HerdrError(j.error.code, j.error.message);
  return j;
}

export interface TaskRunRes { address: string; sessionId?: string; firstMessage?: { sent: boolean; reason?: string } | null; priorLogs?: string[] }
/** Start a fresh, ephemeral agent on a pm task; the server records the run (harness + session id) on the task. */
export async function startTaskRun(task: number, req: { harness: string; model?: string; effort?: string; permissions?: string; chrome?: boolean; message?: string; handoff?: boolean; handoffNote?: string; machine?: string }): Promise<TaskRunRes> {
  // herdr-core errors (not running, bad line…) come back as 200 {error}: throw them, or callers report "started" for nothing
  const j = await post<TaskRunRes & { error?: { code: string; message: string } }>('/api/projects/tasks/' + task + '/run', req);
  if (j.error) throw new HerdrError(j.error.code, j.error.message);
  return j;
}

const STATES = new Set(['idle', 'working', 'blocked', 'done', 'error']);
/** Claude Code stays "working" after its turn while a background shell it started (a dev server…) runs, with msg
 *  "1 shell still running": its turn is over and it waits for the user, so show it as done, not working. */
const BG_ONLY = /^\d+ shells? still running$/i;
export const bgOnly = (t: HTerminal) => t.status?.state === 'working' && BG_ONLY.test((t.status.msg || '').trim());
export const statusOf = (t: HTerminal): AgentStatus => (t.state === 'live' && t.status && STATES.has(t.status.state) ? (bgOnly(t) ? 'done' : t.status.state as AgentStatus) : 'unknown');
/** An agent: a program that reports its status (claude-code, codex, antigravity, ...). */
export const isAgent = (t: HTerminal) => t.state === 'live' && !!t.status?.app;
export const base = (p: string) => p.replace(/\/+$/, '').split('/').pop() || p;
/** What runs in it: the agent's name, else the foreground program, else the command. */
export const programOf = (t: HTerminal) => t.status?.app || t.template || t.foreground?.argv?.[0]?.split('/').pop() || base(t.argv[t.argv.length - 1] ?? '') || 'shell';
/** '' for this Mac, else the added machine's name. */
export const machineOf = (addr: string) => (addr.includes('/') ? addr.slice(0, addr.indexOf('/')) : '');
/** [space, tab] as Herdr.app shows them (its "where" label), else the folder and the terminal's name. */
export function whereOf(t: HTerminal): [string, string] {
  const w = t.labels?.where;
  if (w) { const i = w.indexOf(' / '); return i < 0 ? [w, ''] : [w.slice(0, i), w.slice(i + 3)]; }
  return [base(t.foreground?.cwd || t.cwd), t.name || ''];
}

/** What the left menu shows next to Agents. */
export function summary(ts: Iterable<HTerminal>) {
  const s = { agents: 0, working: 0, blocked: 0, done: 0 };
  for (const t of ts) {
    if (!isAgent(t)) continue;
    s.agents++;
    const st = statusOf(t);
    if (st === 'working') s.working++; else if (st === 'blocked' || st === 'error') s.blocked++; else if (st === 'done') s.done++;
  }
  return s;
}
export type HerdrSummary = ReturnType<typeof summary>;

/** Applies one event to the terminals (by address), returning a new Map when something changed. */
export function applyEvent(ts: Map<string, HTerminal>, e: HEvent): Map<string, HTerminal> {
  const addr = e.terminal;
  if (!addr) return ts;
  const t = ts.get(addr), next = new Map(ts), d = e.data ?? {};
  switch (e.type) {
    case 'created': case 'restarted': next.set(addr, { ...d, address: addr }); return next;
    case 'removed': next.delete(addr); return next;
  }
  if (!t) return ts;
  let u: HTerminal;
  switch (e.type) {
    case 'lost': u = { ...t, ...d, foreground: null }; break;
    case 'finished': u = { ...t, ...d, state: 'finished', foreground: null }; break;
    case 'status': u = { ...t, status: d.status, reported: d.reported }; break;
    case 'turn': u = { ...t, turn: d.turn }; break;
    case 'labels': u = d.record ? { ...d.record, address: addr } : { ...t, labels: d.labels ?? {} }; break;
    case 'foreground': u = { ...t, foreground: d }; break;
    case 'title': case 'keep': case 'size': u = { ...t, ...d }; break;
    default: return ts;
  }
  next.set(addr, u);
  return next;
}

/** Follows herdr-core: a snapshot, then events; reconnects by itself. Returns a stop function. */
export function follow(h: { snapshot: (ts: HTerminal[]) => void; event: (e: HEvent) => void; down: (msg: string) => void }) {
  let es: EventSource | null = null, retry = 0, stopped = false;
  const again = () => { es?.close(); if (!stopped) retry = window.setTimeout(connect, 3000); };
  function connect() {
    es = new EventSource('/api/herdr/events');
    es.addEventListener('snapshot', m => h.snapshot((JSON.parse((m as MessageEvent).data).terminals ?? []) as HTerminal[]));
    es.onmessage = m => {
      const n = JSON.parse(m.data) as { method: string; params: HEvent & { terminals?: HTerminal[] } };
      if (n.method === 'event') h.event(n.params);
      else if (n.method === 'missed') h.snapshot(n.params.terminals ?? []);
    };
    es.addEventListener('down', m => { try { h.down(JSON.parse((m as MessageEvent).data).message); } catch { h.down('herdr-core is not running'); } again(); });
    es.onerror = again;
  }
  connect();
  return () => { stopped = true; clearTimeout(retry); es?.close(); };
}

/** A live terminal over /api/herdr/attach: output bytes in, keys out. */
export class Attachment {
  private ws: WebSocket;
  private enc = new TextEncoder();
  constructor(terminal: string, history: number, on: {
    attached: (cols: number, rows: number) => void; data: (b: Uint8Array) => void; size: (cols: number, rows: number) => void;
    closed: (why: string, final: boolean) => void;
  }, initialSize?: { cols: number; rows: number }) {
    const u = new URL('/api/herdr/attach', location.href);
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    u.searchParams.set('t', terminal);
    u.searchParams.set('history', String(history));
    if (initialSize && initialSize.cols > 0 && initialSize.rows > 0) {
      u.searchParams.set('cols', String(initialSize.cols));
      u.searchParams.set('rows', String(initialSize.rows));
    }
    this.ws = new WebSocket(u);
    this.ws.binaryType = 'arraybuffer';
    let done = false;
    this.ws.onmessage = m => {
      if (typeof m.data !== 'string') { on.data(new Uint8Array(m.data as ArrayBuffer)); return; }
      const j = JSON.parse(m.data);
      if (j.type === 'attached') on.attached(j.cols, j.rows);
      else if (j.type === 'size') on.size(j.cols, j.rows);
      else if (j.type === 'error') { done = true; on.closed(j.error?.message ?? 'error', j.error?.code === 'finished' || j.error?.code === 'not_found'); }
      else if (j.type === 'closed') {
        done = true;
        const r = j.reason ?? {};
        on.closed(r.reason ? r.reason + (r.exit_code != null ? ' (exit ' + r.exit_code + ')' : '') : 'closed', ['exited', 'killed', 'signaled'].includes(r.reason));
      }
    };
    this.ws.onclose = () => { if (!done) on.closed('disconnected', false); };
  }
  send(data: string | Uint8Array<ArrayBuffer>) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(typeof data === 'string' ? this.enc.encode(data) : data); }
  /** Holds a key: the server repeats it every 30 ms until hold('') (resent each second as a keepalive). */
  hold(key: string) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'hold', key })); }
  resize(cols: number, rows: number) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'resize', cols, rows })); }
  close() { this.ws.onclose = null; this.ws.onmessage = null; this.ws.close(); }
}

/** POSIX shell quoting for a task given to an agent's command line. */
export const shq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
