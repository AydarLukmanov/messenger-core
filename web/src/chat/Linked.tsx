import { MENTION_RE, MentionLink, useMentionNames } from './MentionNames';

// Clickable HTTP(S) and www links in message text and rich cards.
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"“”‘’]+/gi;

function* webLinks(text: string) {
  for (const match of text.matchAll(URL_RE)) {
    const raw = match[0];
    const excess = new Map<string, number>();
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
      excess.set(close, raw.split(close).length - raw.split(open).length);
    }
    let end = raw.length;
    while (end > 0) {
      const ch = raw[end - 1];
      const count = excess.get(ch) || 0;
      if (count > 0) excess.set(ch, count - 1);
      else if (!/[.,;:!?'»]/.test(ch)) break;
      end--;
    }
    const label = raw.slice(0, end);
    const href = /^www\./i.test(label) ? 'https://' + label : label;
    if (URL.canParse(href)) yield { index: match.index!, label, href };
  }
}

export function hasWebLink(text: string) {
  return !webLinks(text).next().done;
}

function links(text: string, at = 0) {
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const { index, label, href } of webLinks(text)) {
    out.push(text.slice(last, index));
    out.push(<a key={at + index} href={href} target="_blank" rel="noopener noreferrer" onClick={e => e.stopPropagation()}>{label}</a>);
    last = index + label.length;
  }
  out.push(text.slice(last));
  return out;
}

/** Message text with clickable links; with chatId, WhatsApp "@<number>" mentions show as "@Name" (MentionNames.tsx). */
export function Linked({ text, chatId }: { text: string; chatId?: string }) {
  const names = useMentionNames(chatId, text);
  if (!names) return <>{links(text)}</>;
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(MENTION_RE)) {
    const p = names[m[2]];
    if (!p) continue;
    const start = m.index! + m[1].length, end = start + 1 + m[2].length;
    out.push(...links(text.slice(last, start), last));
    out.push(<MentionLink key={'@' + start} p={p} raw={text.slice(start, end)} />);
    last = end;
  }
  out.push(...links(text.slice(last), last));
  return <>{out}</>;
}
