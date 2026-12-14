// Dynamic network registry populated from /api/status `networks`, plus runtime CSS for each network's badge color.
import type { Account, Chat, NetInfo, Network } from './types';

let list: NetInfo[] = [];
let byId = new Map<string, NetInfo>();

const CSS_ID = 'messenger-net-css';

function cssSafeId(id: string) {
  return /^[a-zA-Z0-9_-]+$/.test(id) ? id : '';
}

function updateNetCSS(nets: NetInfo[]) {
  if (typeof document === 'undefined') return;
  const rules: string[] = [];
  for (const n of nets) {
    const id = cssSafeId(n.id);
    if (!id || !n.color) continue;
    const c = n.color;
    rules.push(
      `.nv .ic.${id}{background:${c}}`,
      `.net.${id}{background:color-mix(in srgb,${c} 78%,#000)}`,
      `#tl .tk.${id}{background:${c}}`,
      `.nd.${id}{background:color-mix(in srgb,${c} 78%,#000)}`,
      `#settings .nd.${id}{background:${c}}`,
      `#help .hp-net.${id} b{color:${c}}`,
      `.cf-chip.${id}.on{border-color:${c}}`,
      `.nc-av .net.${id}{background:${c}}`,
      `.ma-net.${id}{background:${c}}`,
    );
  }
  let el = document.getElementById(CSS_ID) as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = CSS_ID;
    document.head.appendChild(el);
  }
  el.textContent = rules.join('\n');
}

export function setNetworks(nets: NetInfo[]) {
  list = Array.isArray(nets) ? nets : [];
  byId = new Map(list.map(n => [n.id, n]));
  updateNetCSS(list);
}

export const allNetworks = (): NetInfo[] => list;
export const netIds = (): Network[] => list.map(n => n.id);
export const netInfo = (id: Network): NetInfo | undefined => byId.get(id);
export const netName = (id: Network): string => byId.get(id)?.name || id;
export const netLetter = (id: Network): string => byId.get(id)?.letter || (id ? id[0].toUpperCase() : '?');
export const netUI = (id: Network): Record<string, any> => byId.get(id)?.ui || {}; // eslint-disable-line @typescript-eslint/no-explicit-any

export function hasCap(a: Account | undefined, cap: string): boolean {
  return !!a?.caps?.includes(cap);
}

export function acctOfChat(accounts: Account[], chat: Pick<Chat, 'account'> | undefined): Account | undefined {
  return chat ? accounts.find(a => a.id === chat.account) : undefined;
}

export function chatHasCap(accounts: Account[], chat: Pick<Chat, 'account'> | undefined, cap: string): boolean {
  return hasCap(acctOfChat(accounts, chat), cap);
}

/** whether accounts of network net (any of them) have cap; for rows that only know their network */
export function netHasCap(accounts: Account[], net: Network | undefined, cap: string): boolean {
  return !!net && accounts.some(a => a.network === net && hasCap(a, cap));
}

/** whether net is an email network (its chats are mail threads): by its accounts' caps, else its UI hints */
export function isMailNet(accounts: Account[], net: Network | undefined): boolean {
  return !!net && (netHasCap(accounts, net, 'email') || !!netUI(net).inbox);
}

/** the network of a chat ID ("tg2:123") by its account, for chats not in the list yet */
export function netOfChatId(accounts: Account[], chatId: string): Network | undefined {
  const acc = chatId.split(':')[0];
  return accounts.find(a => a.id === acc)?.network;
}

export function isEmailChat(accounts: Account[], chat: Pick<Chat, 'account' | 'network'> | undefined): boolean {
  if (!chat) return false;
  const a = acctOfChat(accounts, chat);
  if (a?.caps) return a.caps.includes('email');
  return !!netUI(chat.network).inbox;
}
