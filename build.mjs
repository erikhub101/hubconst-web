// Copies the HubConst app from ../construction-app into public/ and wires in the Supabase runtime.
// Usage: node build.mjs [path-to-construction-app]
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const src = process.argv[2] || join(here, '..', 'construction-app');
const out = join(here, 'public');
let html = readFileSync(join(src, 'index.html'), 'utf8');
html = html.replace(/<script type="application\/json" id="claude-artifacts-manifest">[\s\S]*?<\/script>\s*/, '');
const inject = '<link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="/hubconst-icon.png"><link rel="apple-touch-icon" href="/hubconst-icon.png">\n<script src="/config.js"></script><script src="/lib/supabase.min.js"></script><script src="/hc-supa.js"></script>\n';
const at = html.indexOf('<script');
if (at < 0) throw new Error('no <script> in index.html');
html = html.slice(0, at) + inject + html.slice(at);
writeFileSync(join(out, 'index.html'), html);
mkdirSync(join(out, 'lib'), { recursive: true });
for (const f of readdirSync(join(src, 'lib'))) copyFileSync(join(src, 'lib', f), join(out, 'lib', f));
for (const f of ['hubconst-logo.png', 'hubconst-icon.png']) if (existsSync(join(src, f))) copyFileSync(join(src, f), join(out, f));
console.log('Built public/index.html (' + html.length + ' bytes)');
