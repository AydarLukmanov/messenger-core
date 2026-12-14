// The in-app guide: one source for the Help dialog (HelpGuide.tsx), the keyboard shortcuts list (Go to… → ?, GoTo.tsx),
// the first-run "What's new" card and the one-time hints. Keep it short and in the app's own words. Each item: a title, one or two sentences, optional keys (shown as <kbd>), optional
// per-network notes (shown as small tags).
import type { Network } from '../core/types';

export const MOD = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl+';
export const ALT = typeof navigator !== 'undefined' && navigator.platform.startsWith('Mac') ? '⌥' : 'Alt+';

export interface HelpItem {
  t: string; // title
  d: string; // what it does / how
  keys?: string[]; // shortcut(s), e.g. [MOD + 'K']
  nets?: Partial<Record<Network, string>>; // what differs per network
}
export interface HelpSection { id: string; icon: string; title: string; items: HelpItem[] }

/** Keyboard shortcuts: [keys (two or more spaces separate keys shown apart), what]. Also Go to… → "?". */
export const SHORTCUTS: [string, string][] = [
  [ALT + '1–9  ' + ALT + '0', 'Switch workspace (Messages, Agents, Projects, Drive, Stream, Activity, Meds, Subscriptions, Dictations, Outgoing) without losing state'],
  [ALT + '`', 'Flip between current and previous workspace (e.g. Agents ↔ Messages)'],
  [ALT + 'D', 'Dictate a task from anywhere (also the 🗣 button beside ☰)'],
  [MOD + 'K', 'Go to… a chat, a recent place, a view (again closes it)'],
  ['/', 'Search chats and messages (also filters Stream and Activity)'],
  ['↓  Enter', 'Search box: into the chat list / open the first match'],
  ['↑ ↓  Home  End', 'Chat list: move between chats (Enter opens)'],
  ['Shift+F10', 'Chat list: the focused chat\'s menu (mute, pin, archive…)'],
  ['?', 'This list of shortcuts'],
  ['N', 'New chat or email'],
  ['↑ ↓  Tab', 'Go to…: choose'],
  ['Enter', 'Go to…: go there (empty box: back to where you were before)'],
  ['Esc', 'Close Go to…, the image viewer, the menu / cancel a reply or an edit / clear the search'],
  ['Enter', 'Composer: send (on a computer; Settings can switch it to ' + MOD + 'Enter)'],
  ['Shift+Enter', 'Composer: new line'],
  ['↑', 'Empty composer: edit your last message'],
  [MOD + 'V', 'Composer: paste pictures or files to send them'],
  [MOD + 'B  ' + MOD + 'I', 'Composer (Telegram, WhatsApp): bold / italic the selection'],
  [MOD + '⇧X  ' + MOD + '⇧M  ' + MOD + '⇧P', 'Composer: strikethrough / monospace / spoiler (Telegram)'],
  ['@', 'Composer in a group: mention a member (↑ ↓ choose, Enter or Tab inserts)'],
  ['←  →', 'Photo viewer: previous / next photo of the chat'],
  ['+  −  0', 'Photo viewer (chat photos, task screenshots, Drive and X pictures): zoom in / out / reset; wheel, pinch or double-click zoom too, drag to pan'],
];

export const HELP: HelpSection[] = [
  {
    id: 'nav', icon: '☰', title: 'Getting around', items: [
      { t: 'Parallel workspaces', d: 'Messages, Agents, Projects, Stream, Activity, Meds, Subscriptions, and any installed plugin views sit at the top of the left panel and keep their state when you switch between them.', keys: [ALT + '1–9', ALT + '`'] },
      { t: 'Messengers and folders', d: 'The left panel: All messengers → a messenger → its accounts. Under the selected one: All chats (or Inbox for email), Unread, Archived. The chat list and Stream show only what is selected.' },
      { t: 'Spaces', d: 'Choose + New space above the chat list. Name it and pick chats, channels or email threads. Open Whole accounts to include future conversations too, then uncheck any noisy chats. Right-click or hold a chat → Spaces to put it in several spaces. Select a space and choose Edit to rename or delete it. Deleting a space keeps all messages.' },
      { t: 'Filtering with spaces', d: 'Switch spaces above the chat list. Unsorted shows conversations outside every space. Use the messenger and folder filters to narrow the list further. Message search, Stream and its timeline follow the space. Try Incoming in Stream to catch up. Spaces are shared across devices. Your selection stays on this device. Notifications are unchanged.' },
      { t: 'Go to…', d: 'One box to jump anywhere: recent places first (Enter goes back to the previous one), then views, folders, accounts and every chat. Also ⤳ next to the tabs.', keys: [MOD + 'K'] },
      { t: 'Stream and Activity', d: 'Stream: all messages of the selected messengers, newest first, with a timeline. Activity: what you did and where you were; click a row to go back there. ⟲ Me in the Stream mixes both.' },
      { t: 'Links to anything', d: 'The address bar follows what you look at, so a reload or a copied link opens the same chat or view; Back/Forward move between views.' },
      { t: 'Outgoing', d: 'Messages that agents wrote for you (they run msg send) wait here instead of going out. Read them, edit the text if needed, then Send or Discard. An agent can attach a picture or file (msg send --file): it shows above the text, which becomes its caption. The left panel shows how many wait. A text over the Telegram limit (4096 characters, 1024 for a caption) goes as several messages, cut between paragraphs; the card says so. An agent can also draft a new email to someone you have no chat with (msg send --email … --subject … --account …): the card shows the address, the Gmail account it goes from and the subject, and Send starts the email thread.', keys: [ALT + '0'] },
      { t: 'Chat projects', d: 'Settings → Chat projects → Set up…: say which of your projects you discuss in each chat (how often, a short note). By project shows the chats of each project. Agents read it with msg projects when they go through your messages.' },
      { t: 'Text size', d: 'Settings → Appearance → App text size scales all text in the app: S, M, L, XL, XXL. Auto (the default) makes it larger on an iPad and keeps it normal on a computer and phone. Message text size sits on top of it, for messages only.' },
      { t: 'More views', d: 'Agents (terminals and coding agents of herdr-core), Projects (~/projects tasks), and any installed plugin views: in the left panel and in Go to….' },
      { t: 'A task’s agent in Projects', d: 'Projects → a running task: 💬 Chat and ⌨ Terminal share one box sized to the screen, so switching never moves the page. The terminal is fitted to that box like Agents → Terminal (the device you use owns its size; tap or type to take it back). The whole grid, its bottom row included, always fits the box; if it can’t at a readable font size (another device’s bigger terminal), the box scrolls and stays at the bottom, where the prompt is, unless you scroll up.' },
      { t: 'Queued messages to agents', d: 'Agents → 💬 Chat (and a task’s live chat in Projects): a message sent while the agent is busy shows at the bottom as a dashed "Queued" bubble until the agent takes it. Claude Code’s and Antigravity’s queues are read from their own files (also what you typed in their terminal); for Codex, what you sent from here.' },
      { t: '🗣 in a message box', d: 'The 🗣 next to a message box (chats, Agents, a task in Projects) types what you say into the box. Sending stops the dictation and clears the box, so the next 🗣 starts from empty. Gemini 3.5 Transcribe is built in (add your Google AI Studio key in Settings → Voice & transcription); additional speech-to-text providers can be installed as plugins.' },
      { t: '🕘 Recent first', d: 'The 🕘 in the top bar (next to ☰ and 🗣; in Projects also 🕘 Recent in the header) flattens the lists: Projects shows the tasks of all projects in one list, the newest-created on top, each with its project name; the chat list goes strictly by the last message, pinned chats no longer on top. Click again for the usual grouping; the choice is remembered.' },
      { t: 'Task status in Projects', d: 'Every task row shows its status: to do (open, not started), in progress (a chat started it and left a note), done or dropped. A live agent on it shows separately (Agent working, Needs you…); an agent whose turn is over but that left a background shell running (a dev server) shows as finished, with "shell running". The header counts to do and in progress.' },
      { t: 'Task order and Details in Projects', d: 'In each project, tasks are one list, newest-created first whether open or done (rows don’t jump while agents work); projects are ordered by their newest task. A folded project shows its live tasks plus the 5 newest others; the rest are under Show N more. Opening a task an agent has worked on shows the agent first; its description, Left off note, links and result are folded under ▸ Details (open by default on a task no agent has touched).' },
      { t: 'Attach an agent to a task', d: 'An agent that runs on no task (a plain new terminal, or Ask agent… that didn’t record itself) shows in Projects under Unsorted agents. 📌 Attach… there, or Agents → ⋯ → Attach to task…, records it on an open task or on a new one; a new task with no project goes to the project unsorted (made on first use; move it later with pm set <id> project <name>). The agent then shows live under that task, and its chat stays in the task’s runs.' },
      { t: 'Mention someone in a task', d: 'Projects → new task: type @ and a name in the title or notes, or press the @ button next to 📎 to search. It lists your chats and contacts from every messenger (Telegram, WhatsApp, Zalo, Gmail); Enter or a click inserts e.g. @Anna (Telegram @anna), so the agent can find that person with msg.', keys: ['@'] },
      { t: 'Mark done or Discard', d: 'Projects → open a task: Mark done when it is finished; Discard when you changed your mind and won’t do it (asks first). A discarded task is kept as dropped, under All, so agents don’t propose it again.' },
      { t: 'Edit a task before starting it', d: 'In Projects, open a task and choose Edit task. Update its title or description, then choose Save changes. The next agent run uses the saved text.' },
      { t: 'Hand off a task', d: 'Projects → a task with a live or past agent: tap ↪ Hand off (in the agent bar or at the bottom) to open the handoff modal, pick another agent/model, and pass along prior logs and an optional note.' },
      { t: 'Launch presets', d: 'Projects → launch settings: Save preset… keeps a harness, model, effort and permissions under a name; Make default puts it first. Presets are shared with agents: ask one to start a task and it offers them (pm start <task> <preset>), going into model or effort only when you ask. With Codex, Model lists every model Codex itself offers, newest first: new ones appear after Codex has run once and you reload the page.' },
      { t: 'Task working directory', d: 'An explicit task repo always wins. Otherwise, a project with exactly one repo declared under Repos: uses that folder. Projects with several repos or none fall back to the projects folder; life keeps its meta project folder.' },
      { t: 'Run a task on another machine', d: 'Projects → a task → Machine: This Mac or a machine added to herdr-core (hc machine add). The agent starts there in that machine’s clone of the task’s repo (found by its git origin; else its home folder). pm and msg stay on the Mac, so the agent ends its last reply with a Result section. The task shows where it ran (on <machine>) and the live agent’s badge names the machine. From a shell or an agent: pm start <task> --on <machine>.' },
      { t: 'Dictate a task', d: 'The 🗣 button beside ☰ (on a phone: at the end of the search row) records a task from anywhere; press ✨ Sort it out to have Claude or DeepSeek (picker beside it) suggest the project, title, harness and model; nothing is sent until you press it. DeepSeek tokens and cost are on Subscriptions. ▶ Run starts an agent on it with the same harness, model and effort picker as Projects.', keys: [ALT + 'D'] },
    ],
  },
  {
    id: 'chats', icon: '💬', title: 'Chats', items: [
      { t: 'Chat list', d: 'Chips on top filter by messenger, account and Unread. Pinned chats come first. “Draft:” marks unsent text, @ marks unread mentions or replies to you, 🔕 a muted chat.' },
      { t: 'Chat menu', d: 'Right-click a chat (phone: hold it) or ⋯ in the chat header: Mark as read / unread, Mute, Pin, Archive, Copy link, Delete or leave (asks first).', keys: ['Shift+F10'],
        nets: { telegram: 'synced with Telegram', whatsapp: 'synced with WhatsApp', gmail: 'archive, read, Trash synced; mute and pin in this app only', zalo: 'kept in this app only' } },
      { t: 'Message menu', d: 'Right-click a message, hover → ⋯ / ☺, or hold it on the phone: React, Reply, Edit, Copy text, Forward…, Select, Delete….',
        nets: { telegram: 'reactions, edit (48 h), delete for everyone', whatsapp: 'reactions with any emoji (⌄ opens the picker), delete for everyone (about 2 days)', gmail: 'Delete moves to Trash; no reactions', zalo: 'the 6 free Zalo reactions; take back your own messages' } },
      { t: 'Select several', d: 'Message menu → Select, then tap messages: Copy, Forward or Delete them together.' },
      { t: 'Forward', d: 'Pick any chat. Inside one Telegram or WhatsApp account it is a real forward; elsewhere the text (and pictures/files where the target takes them) is sent as a copy.' },
      { t: 'Reply and edit', d: '↩ on a message (or the menu) quotes it; Esc cancels. ↑ in an empty message box edits your last message.', keys: ['↑', 'Esc'] },
      { t: 'Sending', d: '🕓 while sending, ✓ sent, ✓✓ delivered, blue ✓✓ read. A failed message shows ⚠ Not sent · Retry · Delete. Unsent text stays as a draft per chat.' },
      { t: 'Files and pictures', d: 'Drop files on the chat, paste them, or use the 📎 button: up to 10 at once, each with a preview and its own ✕; the text goes with the first as its caption. Sent items appear in the chat immediately with a live upload queue, progress bar, cancel and retry. 🏷️ opens stickers, 😊 emoji.', keys: [MOD + 'V'],
        nets: { telegram: 'any file, stickers', whatsapp: 'any file', zalo: 'pictures (JPEG/PNG), stickers', gmail: 'reply text only' } },
      { t: 'Voice messages', d: 'Empty message box: hold 🎙 to record and let go to send; slide left to cancel. A tap records hands-free: ✕ or Esc cancels, ➤ or Enter sends.',
        nets: { telegram: 'voice message with waveform', whatsapp: 'voice note (PTT)', zalo: 'not available', gmail: 'not available' } },
      { t: 'Formatting and mentions', d: 'Select text for the B / I / S / </> bar, or use ' + MOD + 'B, ' + MOD + 'I, ' + MOD + '⇧X, ' + MOD + '⇧M, ' + MOD + '⇧P. Type @ in a group to mention someone. In WhatsApp, a mention shows as @Name: click it for that person’s profile (with a Message button).', keys: [MOD + 'B', '@'],
        nets: { telegram: '**bold** __italic__ ~~strike~~ `code` ||spoiler|| sent as real formatting; @username mentions', whatsapp: '*bold* _italic_ ~strike~ `code`; @mentions notify', zalo: '@name as plain text', gmail: 'plain text' } },
      { t: 'Media', d: 'Images start folded so captions and messages stay easy to scan. Click Show image to load and expand one, Hide image to fold it again, or the expanded image to open the gallery (← →, zoom, ⤓). Voice and audio play inline at 1× / 1.5× / 2×; web addresses in messages and captions open in a new tab. Zalo links shared as contacts open directly too.' },
      { t: 'New chat', d: '✎ next to the tabs: type a name, @username or phone number to find people, groups or channels, or switch to New email.', keys: ['N'] },
      { t: 'Chat info', d: 'Click the chat\'s name in its header: picture, phone / @username, members (click one to message them) and stored media counts.' },
      { t: 'Where you left off', d: 'A blue “your last visit” line marks what came after your last visit; ↓ with a count appears when you scroll up.' },
    ],
  },
  {
    id: 'search', icon: '🔍', title: 'Search', items: [
      { t: 'Chats and messages', d: 'The box above the chat list finds chats by name; from two letters it also lists matching messages of every chat (archived too), newest first. Click one to open the chat at that message.', keys: ['/'] },
      { t: 'In a chat', d: '🔍 in the chat header searches that chat\'s stored messages; ↑ ↓ choose, Enter jumps to it, Esc closes.' },
      { t: 'Only what is stored', d: 'Search covers the messages this app has stored. Older history loads as you scroll up in a chat.' },
    ],
  },
  {
    id: 'keys', icon: '⌨', title: 'Keyboard shortcuts', items: [], // filled from SHORTCUTS
  },
  {
    id: 'notify', icon: '🔔', title: 'Notifications and app', items: [
      { t: 'Turn them on', d: 'Left panel bottom → 🔕 Notifications, or Settings. A notification shows for each new incoming message while the app is open in some tab; not for muted or archived chats or the chat you are looking at. Click it to open the chat.' },
      { t: 'Sound and preview', d: '♪ Sound adds a chime; turning off the text preview shows only “New message”.' },
      { t: 'Full screen', d: 'Left panel bottom → ⤢ Full screen hides the browser bars and tabs; click ⤡ Exit full screen (or press Esc) to leave. Not offered where the browser doesn\'t allow it (iPhone Safari).' },
      { t: 'Unread badge', d: 'The tab title, the favicon and the installed app\'s icon show how many chats have unread messages.' },
      { t: 'Install as an app', d: '⤓ Install app (Chrome, Edge, Android) or on iPhone Safari → Share → Add to Home Screen. On iPhone notifications only work in the Home Screen app.' },
      { t: 'Offline and reconnecting', d: 'A banner shows when the server can\'t be reached and counts down to the next try (Retry now). Text sent meanwhile waits and goes out on reconnect. An account that dropped shows Reconnect in the chat header and above the chat list. Archive and delete wait 5 s behind an Undo.' },
      { t: 'Limit', d: 'There is no push server: nothing arrives while every tab of the app is closed. Notifications need https or localhost.' },
    ],
  },
  {
    id: 'phone', icon: '📱', title: 'On a phone', items: [
      { t: 'One pane at a time', d: 'The chat list, then the chat. ‹ , the phone\'s back gesture or a swipe right goes back to the list.' },
      { t: 'Left panel', d: '☰ or a swipe right from the left edge opens messengers and folders; a swipe left closes it.' },
      { t: 'Hold for menus', d: 'Hold a message for reactions and its menu; hold a chat in the list for mute, pin, archive and delete.' },
      { t: 'Sending', d: 'Enter adds a new line, the Send button sends.' },
      { t: 'Download files from the Mac', d: 'Files put in ~/.messenger/data/downloads open at /api/downloads/<name> on this app\'s address (after signing in), e.g. app builds an agent made.' },
      { t: 'Mac stays awake', d: 'While the server runs, the Mac does not go to sleep on its own, so the phone can always reach it. A closed lid still sleeps it unless you run sudo pmset -a disablesleep 1 once (0 undoes it). KEEP_AWAKE=0 in .env turns this off.' },
    ],
  },
  {
    id: 'nets', icon: '⚖', title: 'What each network can do', items: [
      { t: 'Telegram', d: 'Send text, files, stickers; reply, edit (48 h), react, forward, delete for me or everyone; mute, pin, archive and read are synced. Shows typing and who is online. Older history loads from Telegram.' },
      { t: 'WhatsApp', d: 'Send text and pictures; reply, react, forward, delete for me or (about 2 days) for everyone; no editing. Older history must come from your phone and may not arrive. No typing / online status.' },
      { t: 'Gmail', d: 'Each thread is a chat; typing replies to all. New email via ✎ New. Delete moves to Trash; archive and read are synced; mute and pin stay in this app. No reactions or editing.' },
      { t: 'Zalo', d: 'Send text, pictures, stickers; the 6 reactions free Zalo has (❤️ 👍 😆 😮 😢 😡; others show when people send them); take back your own messages. No editing. Chat settings (mute, pin, archive) stay in this app. Only one Zalo Web session: opening chat.zalo.me disconnects this one.' },
      { t: 'Read receipts', d: 'Opening a chat doesn\'t send read receipts (Gmail: opening a thread marks it read in Gmail). Mark as read in the chat menu does, where the network syncs it.' },
    ],
  },
];

/** The shortcuts section, filled from SHORTCUTS. */
HELP.find(s => s.id === 'keys')!.items = SHORTCUTS.map(([k, d]) => ({ t: d, d: '', keys: k.split(/\s{2,}/) }));

/** "What's new" card (first run, and once again whenever VERSION goes up). */
export const WHATS_NEW = {
  version: 1,
  title: 'What\'s new',
  items: [
    ['⋯', 'Right-click (or hold) a message: forward, select several, delete. Right-click a chat: mute, pin, archive.'],
    ['🔍', 'Search follows your space and messenger filters; 🔍 in a chat searches just that one.'],
    ['✎', 'Start a new chat or email with ✎ or N; click a chat\'s name for its info.'],
    ['🔔', 'Notifications, an unread badge and “Install app”: bottom of the left panel.'],
    [MOD + 'K', 'Go to anything; ? lists every shortcut.'],
  ] as [string, string][],
};

/** One-time hints, shown in context until dismissed (or until you use the feature). */
export const HINTS = {
  msgmenu: ['Tip: right-click a message (or hover → ⋯) to reply, forward, select several or delete.', 'Tip: hold a message to react, reply, forward, select several or delete.'],
  chatmenu: ['Tip: right-click a chat to mute, pin, archive or mark it unread.', 'Tip: hold a chat to mute, pin, archive or mark it unread.'],
} as const; // [computer, touch screen]
export type HintId = keyof typeof HINTS;

/** A tooltip that names its shortcut: tipKey('Go to…', MOD + 'K') → "Go to… (⌘K)". */
export const tipKey = (title: string, key?: string) => (key ? title + ' (' + key + ')' : title);

/** All help text as plain lowercase words, for the guide's filter box. */
export const helpText = (i: HelpItem) => (i.t + ' ' + i.d + ' ' + (i.keys || []).join(' ') + ' ' + Object.entries(i.nets || {}).flat().join(' ')).toLowerCase();
