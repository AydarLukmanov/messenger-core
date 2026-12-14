// Shared space definitions, with a separate active filter for each device.
import { create } from 'zustand';
import { api } from './api';
import type { Chat } from './types';

export interface Space {
  id: string;
  name: string;
  accounts: string[];
  chats: string[];
  except: string[];
}
export interface Spaces { revision: number; items: Space[] }
type Source = Pick<Chat, 'id' | 'account'>;
type Match = (c: Source) => boolean;

export function membership(space: Space): Match {
  const accounts = new Set(space.accounts), chats = new Set(space.chats), except = new Set(space.except);
  return c => chats.has(c.id) || (accounts.has(c.account) && !except.has(c.id));
}

const all = () => true;
const none = () => false;
function filters(data: Spaces) {
  const named = data.items.map(s => ({ id: s.id, name: s.name, match: membership(s) }));
  const unsorted = (c: Source) => !named.some(s => s.match(c));
  return [{ id: '', name: 'All spaces', match: all }, ...named, { id: 'unsorted', name: 'Unsorted', match: unsorted }];
}

function saved() {
  try { return localStorage.getItem('activeSpace') || ''; } catch { return ''; }
}
function remember(id: string) {
  try { localStorage.setItem('activeSpace', id); } catch { /* private mode */ }
}

const empty: Spaces = { revision: -1, items: [] };
const initial = saved();
export const useSpaces = create(() => ({
  data: empty, options: filters(empty), id: initial, match: (initial ? none : all) as Match, failed: false,
}));

export function pickSpace(id: string) {
  const { options } = useSpaces.getState();
  const next = options.find(s => s.id === id) || options[0];
  remember(next.id);
  useSpaces.setState({ id: next.id, match: next.match });
}

function receive(data: Spaces) {
  const current = useSpaces.getState();
  if (data.revision <= current.data.revision) return;
  const options = filters(data);
  const active = (data.items.length && options.find(s => s.id === current.id)) || options[0];
  if (active.id !== current.id) remember(active.id);
  useSpaces.setState({ data, options, id: active.id, match: active.match, failed: false });
}

export async function loadSpaces() {
  try { receive(await api<Spaces>('/api/spaces')); }
  catch { if (useSpaces.getState().data.revision < 0) useSpaces.setState({ failed: true }); }
}

export async function saveSpaces(data: Spaces) {
  try { receive(await api<Spaces>('/api/spaces', data)); }
  catch (e) { void loadSpaces(); throw e; }
}
