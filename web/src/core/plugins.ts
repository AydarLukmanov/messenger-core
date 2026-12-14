// Frontend plugin registry: compiled-in plugins (loaded via virtual:messenger-plugins) register their
// workspace views (e.g. Drive, X), settings sections, chat header/row extras, and usage cards.
import type { ComponentType, ReactNode } from 'react';
import type { Chat } from './types';

export interface PluginView {
  id: string;
  path: string;          // e.g. '/drive', '/x'
  label: string;         // nav & workspace switcher label
  icon: ReactNode;       // nav icon
  title?: string;        // tooltip in nav
  goToHint?: string;     // subtitle in GoTo palette
  keyCode?: string;      // optional Alt+<key> shortcut, e.g. 'Digit4'
  keyHint?: string;      // e.g. '4'
  bodyClass?: string;    // optional document.body class while active (e.g. 'drive')
  subPath?: boolean;     // URL supports /<path>/<subpath> stored in store.subpaths[id]
  Component: ComponentType<{ visible: boolean }>;
}

export interface PluginSettingsSection {
  id: string;
  Component: ComponentType;
}

export interface UIPlugin {
  id: string;
  views?: PluginView[];
  settings?: PluginSettingsSection[];
  chatHeader?: ComponentType<{ chat: Chat }>[];
  chatRowBadges?: ComponentType<{ chat: Chat }>[];
  chatRowPreviewPrefix?: ((chat: Chat) => string | null)[];
  usageSections?: ComponentType<{ visible: boolean; refresh: number }>[];
}

const plugins: UIPlugin[] = [];

export function registerPlugin(p: UIPlugin) {
  if (plugins.some(x => x.id === p.id)) return;
  plugins.push(p);
}

export const pluginViews = (): PluginView[] => plugins.flatMap(p => p.views ?? []);
export const pluginView = (id: string): PluginView | undefined => pluginViews().find(v => v.id === id);
export const pluginSettings = (): PluginSettingsSection[] => plugins.flatMap(p => p.settings ?? []);
export const pluginChatHeaderExtras = () => plugins.flatMap(p => p.chatHeader ?? []);
export const pluginChatRowBadges = () => plugins.flatMap(p => p.chatRowBadges ?? []);
export const pluginChatRowPreviewPrefix = (chat: Chat): string => {
  for (const p of plugins) {
    for (const fn of p.chatRowPreviewPrefix ?? []) {
      const s = fn(chat);
      if (s) return s;
    }
  }
  return '';
};
export const pluginUsageSections = () => plugins.flatMap(p => p.usageSections ?? []);
