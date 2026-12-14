import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import type { Plugin as PostcssPlugin } from 'postcss';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Discover plugin web/index.tsx entrypoints from GO_MAIN's go.work (if present).
function discoverPluginWebEntries(): { entries: string[]; dirs: string[] } {
  const goMain = process.env.GO_MAIN ? path.resolve(repoRoot, process.env.GO_MAIN) : repoRoot;
  const goWork = path.join(goMain, 'go.work');
  if (!fs.existsSync(goWork)) return { entries: [], dirs: [] };
  const text = fs.readFileSync(goWork, 'utf8');
  const rels: string[] = [];
  const block = /use\s*\(([\s\S]*?)\)/g;
  let m: RegExpExecArray | null;
  while ((m = block.exec(text))) {
    for (const line of m[1].split('\n')) {
      const clean = line.replace(/\/\/.*$/, '').trim().replace(/^["']|["']$/g, '');
      if (clean) rels.push(clean);
    }
  }
  const single = /^\s*use\s+([^\s(]+)/gm;
  while ((m = single.exec(text))) {
    const clean = m[1].replace(/^["']|["']$/g, '');
    if (clean) rels.push(clean);
  }
  const entries: string[] = [];
  const dirs: string[] = [];
  for (const rel of rels) {
    const dir = path.resolve(goMain, rel);
    if (dir === repoRoot || dir === goMain) continue;
    for (const name of ['web/index.tsx', 'web/index.ts']) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) {
        entries.push(p);
        dirs.push(path.join(dir, 'web'));
        break;
      }
    }
  }
  return { entries, dirs };
}

const VIRTUAL_ID = 'virtual:messenger-plugins';
const RESOLVED_ID = '\0' + VIRTUAL_ID;

function messengerPluginsVite(entries: string[]): Plugin {
  return {
    name: 'messenger-plugins',
    resolveId(id) {
      if (id === VIRTUAL_ID) return RESOLVED_ID;
      return null;
    },
    load(id) {
      if (id !== RESOLVED_ID) return null;
      return entries.map(p => `import ${JSON.stringify(p)};`).join('\n') + '\n';
    },
  };
}

// Every pixel font size in the CSS follows the app text size (Settings → App text size, core/prefs.ts):
// at build time `font-size:13px` becomes `calc(13px*var(--fs,1))`, and so does the size in a `font:` shorthand.
// Values that already use var()/calc() (e.g. the composer's iOS no-zoom minimum) are left alone.
const PX = /(^|[\s(])(\d*\.?\d+)px\b/;
const scaleFonts: PostcssPlugin = {
  postcssPlugin: 'scale-fonts',
  Declaration(d) {
    if ((d.prop !== 'font-size' && d.prop !== 'font') || /var\(|calc\(/.test(d.value)) return;
    d.value = d.value.replace(PX, (_, pre, n) => `${pre}calc(${n}px*var(--fs,1))`);
  },
};

const { entries: pluginEntries, dirs: pluginDirs } = discoverPluginWebEntries();

// `npm run dev` serves the UI with hot reload and sends /api, /login, /logout to the running Go server.
const backend = { target: 'http://127.0.0.1:8787', changeOrigin: true };
export default defineConfig({
  plugins: [react(), messengerPluginsVite(pluginEntries)],
  resolve: {
    alias: {
      '@messenger': path.resolve(__dirname, 'src'),
      react: path.resolve(__dirname, 'node_modules/react'),
      'react-dom': path.resolve(__dirname, 'node_modules/react-dom'),
    },
  },
  css: { postcss: { plugins: [scaleFonts] } },
  server: {
    port: 5173,
    fs: { allow: [__dirname, ...pluginDirs] },
    proxy: { '/api': backend, '/login': backend, '/logout': backend },
  },
  build: { target: 'es2022', chunkSizeWarningLimit: 800 },
});
