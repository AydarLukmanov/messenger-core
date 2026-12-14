// Code splitting: views and dialogs that most sessions never open (or open later) live in their own JS
// chunks, loaded on first use, so the main bundle that every page load parses stays small.
// The Agents view alone (xterm.js) was ~40% of the old single 736 KB bundle.
// Rule for other files: import these views and their show… functions from here, never directly,
// or the bundler pulls the whole module back into the main chunk.
import { Suspense, type ReactNode } from 'react';
import { ErrorBoundary, lazyImport, lazyNamed, viewLoading as loading } from './chunkRecovery';
import type { SettingsPage } from '../settings/Settings';
import type { Chat } from './types';

const loadSpacesDialog = () => import('../chatlist/SpacesDialog');
const SpacesDialogL = lazyNamed(loadSpacesDialog, 'SpacesDialog');
const loadSettings = () => import('../settings/Settings');
const loadNewChat = () => import('../chat/NewChat');
const loadChatInfo = () => import('../chat/ChatInfo');

const AgentsL = lazyNamed(() => import('../agents/Agents'), 'Agents');
const ProjectsL = lazyNamed(() => import('../projects/Projects'), 'Projects');
const MedsL = lazyNamed(() => import('../meds/Meds'), 'Meds');
const UsageL = lazyNamed(() => import('../usage/Usage'), 'Usage');
const DictationsL = lazyNamed(() => import('../voice/Dictations'), 'Dictations');
const OutgoingL = lazyNamed(() => import('../outgoing/Outgoing'), 'Outgoing');
const ChatProjectsL = lazyNamed(() => import('../projects/ChatProjects'), 'ChatProjects');
const AccountDialogL = lazyNamed(() => import('../accounts/AccountDialog'), 'AccountDialog');
const SettingsL = lazyNamed(loadSettings, 'Settings');
const NewChatDialogL = lazyNamed(loadNewChat, 'NewChatDialog');
const ChatInfoPanelL = lazyNamed(loadChatInfo, 'ChatInfoPanel');

const wrap = (node: ReactNode, fallback: ReactNode = null, scope: 'pane' | 'dialog' = 'pane') => (
  <ErrorBoundary scope={scope}><Suspense fallback={fallback}>{node}</Suspense></ErrorBoundary>
);

export const Agents = ({ visible }: { visible: boolean }) => wrap(<AgentsL visible={visible} />, visible ? loading : null);
export const Projects = ({ visible }: { visible: boolean }) => wrap(<ProjectsL visible={visible} />, visible ? loading : null);
export const Meds = ({ visible }: { visible: boolean }) => wrap(<MedsL visible={visible} />, visible ? loading : null);
export const Usage = ({ visible }: { visible: boolean }) => wrap(<UsageL visible={visible} />, visible ? loading : null);
export const Dictations = ({ visible }: { visible: boolean }) => wrap(<DictationsL visible={visible} />, visible ? loading : null);
export const Outgoing = ({ visible }: { visible: boolean }) => wrap(<OutgoingL visible={visible} />, visible ? loading : null);
/** A page inside the Settings dialog (Settings.tsx). */
export const ChatProjects = ({ leave }: { leave: () => void }) => wrap(<ChatProjectsL leave={leave} />, loading);
export const AccountDialog = () => wrap(<AccountDialogL />, null, 'dialog');
export const SpacesDialog = () => wrap(<SpacesDialogL />, null, 'dialog');
export const Settings = () => wrap(<SettingsL />, null, 'dialog');
export const NewChatDialog = () => wrap(<NewChatDialogL />, null, 'dialog');
export const ChatInfoPanel = () => wrap(<ChatInfoPanelL />, null, 'dialog');

// The dialogs above are mounted at start-up (their chunks load right after the first paint); a click that
// comes before that waits for the chunk and for React to mount the dialog (two frames), then opens it.
const frames = () => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())));
const later = <M,>(load: () => Promise<M>, run: (m: M) => void) => { lazyImport(load)().then(async m => { await frames(); run(m); }, () => {}); };

export const showSpaces = (request: Parameters<typeof import('../chatlist/SpacesDialog').showSpaces>[0]) => later(loadSpacesDialog, m => m.showSpaces(request));
export const showSettings = (page?: SettingsPage) => later(loadSettings, m => m.showSettings(page));
export const showChatInfo = (chat: Chat) => later(loadChatInfo, m => m.showChatInfo(chat));
export const showNewChat = (...a: Parameters<typeof import('../chat/NewChat').showNewChat>) => later(loadNewChat, m => m.showNewChat(...a));

export function NewChatButton() {
  return <button id="newchat" type="button" title="New chat or email (N)" aria-label="New chat" onClick={() => showNewChat()}>✎</button>;
}
