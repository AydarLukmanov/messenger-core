// Shapes of the Go server's JSON (store.go, accounts.go, web_events_hub.go).
export type Network = string;
export type Folder = 'all' | 'unread' | 'archived';

export interface NetInfo {
  id: Network;
  prefix: string;
  name: string;
  letter: string;
  color?: string;
  how?: string;
  removes?: string;
  single?: boolean;
  ui?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface CardField {
  name: string;
  type?: string;
  label?: string;
  placeholder?: string;
  autoComplete?: string;
  inputMode?: string;
  required?: boolean;
  autoFocus?: boolean;
}

export interface CardConfirm {
  title: string;
  body?: string;
  ok?: string;
  danger?: boolean;
}

export interface CardPart {
  kind: 'text' | 'error' | 'hint' | 'warn' | 'steps' | 'qr' | 'form' | 'button' | 'toggle' | 'details' | 'localOnly';
  text?: string;
  hint?: string;
  items?: string[];
  action?: string;
  url?: string;
  fields?: CardField[];
  submit?: string;
  busy?: string;
  primary?: boolean;
  then?: string;
  confirm?: CardConfirm;
  setting?: string;
  value?: boolean;
  parts?: CardPart[];
  alt?: string;
}

export interface Card {
  title?: string;
  prompt?: boolean;
  wide?: boolean;
  sticky?: boolean;
  parts: CardPart[];
}

export interface Account {
  id: string;
  network: Network;
  state: string;
  stateLabel?: string;
  label?: string;
  error?: string;
  caps?: string[];
  card?: Card;
  infoCard?: Card;
  settings?: Record<string, unknown>;
  syncing?: boolean; // fetching history right now (accounts_sync_state.go)
}

export interface Chat {
  supportStatus?: string;
  supportPlan?: string;
  supportAdmin?: string;
  id: string;
  network: Network;
  account: string;
  name: string;
  isGroup: boolean;
  lastText: string;
  lastTs: number;
  unread: number;
  archived?: boolean;
  isForum?: boolean;
  pinned?: boolean; // chat management (ChatRowMenu.tsx)
  mutedUntil?: number; // unix seconds, -1 = forever; only sent while muted
}

export interface Topic {
  id: number;
  title: string;
  unread: number;
  lastTs: number;
  lastText: string;
  pinned?: boolean;
  closed?: boolean;
}

export interface Reaction {
  emoji: string;
  count: number;
  mine?: boolean;
}

export type MediaKind = 'photo' | 'video' | 'audio' | 'voice' | 'sticker' | 'document';

export interface Message {
  chatId: string;
  id: string;
  sender: string;
  fromMe: boolean;
  text: string;
  ts: number; // unix seconds
  status?: number; // own messages: 1 sent, 2 delivered, 3 read
  media?: MediaKind;
  mime?: string;
  fileName?: string;
  reactions?: Reaction[];
  forward?: string;
  forwardChatId?: string;
  forwardMsgId?: string;
  replyToId?: string;
  replySender?: string;
  replyText?: string;
  topic?: number;
  edited?: boolean;
}

export interface StreamItem extends Message {
  seq: number;
  chatName: string;
  network: Network;
  account: string;
  isGroup: boolean;
  isForum?: boolean;
}

/** One message on the stream's timeline strip. */
export interface Tick {
  t: number;
  o?: boolean; // outgoing
  n: Network;
}

export interface Sticker {
  id: string;
  cateId?: string;
  emoji?: string;
  mime?: string;
  thumb?: boolean;
  type?: number;
}

/** Server-Sent Events from /api/events. */
export type ServerEvent =
  | { type: 'message'; data: Message }
  | { type: 'edited'; data: { chatId: string; id: string; text: string; edited: boolean } }
  | { type: 'reactions'; data: { chatId: string; id: string; reactions: Reaction[] | null } }
  | { type: 'receipt'; data: { chatId: string; ids?: string[]; maxId?: number; status: number } }
  | { type: 'deleted'; data: { chatId: string; ids: string[]; text?: string } } // text: kept as a "deleted" note (MessageMenu.tsx)
  | { type: 'pins'; data: { chatId: string } } // pinned messages changed (ChatNav.tsx)
  | { type: 'upload'; data: { uploadId: string; chatId: string; stage: 'network' | 'finalizing' | 'done'; uploaded: number; total: number; msgId?: string } }
  | { type: 'chats'; data: null }
  | { type: 'interaction'; data: Interaction }
  | { type: 'status'; data: null };

/** One entry of the interaction log (interactions.go): cmd = an action the server ran, ui = navigation etc. ts in ms. */
export interface Interaction {
  seq: number;
  ts: number;
  origin: 'cmd' | 'ui';
  kind: string;
  device?: string;
  session?: string;
  chatId?: string;
  msgId?: string;
  topic?: number;
  status?: number;
  ms?: number;
  data?: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  chatName?: string;
  network?: Network;
  msgText?: string;
  msgMedia?: MediaKind;
}

/** A place visited or acted in (GET /api/places). */
export interface Place {
  path: string;
  kind: string;
  title?: string;
  chatId?: string;
  chatName?: string;
  network?: Network;
  agent?: string;
  sessionId?: string;
  cwd?: string;
  machine?: string;
  terminal?: string;
  last: number;
  visits: number;
  actions: number;
}

/** What the chat list and the stream show: net '' = every messenger, acct '' = every account of net. */
export interface Sel {
  net: Network | '';
  acct: string;
  folder: Folder;
}
