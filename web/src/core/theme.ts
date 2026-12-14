// Light / dark theme. "auto" follows the system (prefers-color-scheme); the choice is kept in localStorage.
// index.html applies the saved choice before the first paint, so there is no flash of the wrong theme.
import { useEffect, useState } from 'react';

export type ThemeChoice = 'auto' | 'light' | 'dark';
const KEY = 'theme';
const NEXT: Record<ThemeChoice, ThemeChoice> = { auto: 'light', light: 'dark', dark: 'auto' };
const mq = window.matchMedia('(prefers-color-scheme: light)');

function saved(): ThemeChoice {
  const v = localStorage.getItem(KEY);
  return v === 'light' || v === 'dark' ? v : 'auto';
}

function apply(choice: ThemeChoice) {
  const root = document.documentElement;
  if (choice === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', choice);
  const light = choice === 'light' || (choice === 'auto' && mq.matches);
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', light ? '#f5f6f8' : '#151a21');
}

// one choice shared by every useTheme() (the Settings dialog and anything else showing it)
let current: ThemeChoice = saved();
const subs = new Set<(c: ThemeChoice) => void>();
mq.addEventListener('change', () => { if (current === 'auto') apply('auto'); });

/** Sets and saves the theme. */
export function setTheme(n: ThemeChoice) {
  try { if (n === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, n); } catch { /* private mode */ }
  current = n;
  apply(n);
  for (const fn of subs) fn(n);
}

export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>(current);
  useEffect(() => {
    apply(current);
    setChoice(current);
    subs.add(setChoice);
    return () => { subs.delete(setChoice); };
  }, []);
  const cycle = () => setTheme(NEXT[current]);
  return { choice, cycle, set: setTheme };
}

/** Whether the light theme is showing now (saved choice, or the system setting under Auto). */
export function isLight() {
  const t = document.documentElement.getAttribute('data-theme');
  return t === 'light' || (t !== 'dark' && mq.matches);
}

/** Calls fn whenever the shown theme may have changed (theme switch or system setting); returns the unsubscribe. */
export function onThemeChange(fn: () => void) {
  const mo = new MutationObserver(fn);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  mq.addEventListener('change', fn);
  return () => { mo.disconnect(); mq.removeEventListener('change', fn); };
}

// xterm colour sets: the dark one is the original look; the light one has ANSI colours that read on white
export const TERM_DARK = { background: '#0b0e13', foreground: '#c8ccd4', cursor: '#c8ccd4', cursorAccent: '#0b0e13', selectionBackground: '#3a4a66' };
export const TERM_LIGHT = {
  background: '#ffffff', foreground: '#24292f', cursor: '#24292f', cursorAccent: '#ffffff', selectionBackground: '#b6d3ff',
  black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#7d4e00', blue: '#0969da', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
  brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#1a7f37', brightYellow: '#633c01', brightBlue: '#218bff', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#8c959f',
};
export const termTheme = () => (isLight() ? TERM_LIGHT : TERM_DARK);
