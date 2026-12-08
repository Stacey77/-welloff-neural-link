import { spawn, execFile, type ChildProcess } from 'child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { dirname, join, normalize, resolve, sep, isAbsolute } from 'path';
import { createServer } from 'net';
import { randomBytes } from 'crypto';
import AdmZip from 'adm-zip';
import { DATA_DIR, REPO_ROOT, readJson, writeJson } from '../ide/workspace.js';
import { envValue } from '../llm/catalog.js';

export type Origin = 'claude' | 'ai-studio' | 'perplexity' | 'antigravity' | 'other';
export type StackKind = 'static' | 'jsx-artifact' | 'vite' | 'next' | 'node' | 'python' | 'docker' | 'unknown';

export interface Stack { kind: StackKind; detail: string; pm?: 'npm' | 'pnpm' | 'yarn'; entry?: string; py?: 'streamlit' | 'fastapi' | 'flask' | 'gradio' | 'plain'; envKeys: string[] }
export interface LogLine { t: number; level: 'info' | 'error'; msg: string }
export interface App {
  id: string;
  name: string;
  origin: Origin;
  source: { type: 'github' | 'zip' | 'folder'; ref: string };
  dir: string;
  managed: boolean;
  stack: Stack;
  status: 'stopped' | 'installing' | 'starting' | 'running' | 'error';
  port?: number;
  url?: string;
  error?: string;
  createdAt: number;
  logs: LogLine[];
}

const APPS_DIR = join(REPO_ROOT, 'apps');
const STORE = join(DATA_DIR, 'apps', 'apps.json');
const ENV_DIR = join(DATA_DIR, 'apps', 'env');
const MAX_ZIP_BYTES = 80 * 1024 * 1024;

let apps: App[] = readJson<App[]>(STORE, []).map((a) => ({ ...a, status: 'stopped', port: undefined, url: undefined, logs: a.logs?.slice(-200) ?? [] }));
const procs = new Map<string, ChildProcess>();
let saveTimer: NodeJS.Timeout | undefined;
function save(): void {
  if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = undefined; writeJson(STORE, apps.map((a) => ({ ...a, logs: a.logs.slice(-200) }))); }, 300);
}
function log(a: App, msg: string, level: LogLine['level'] = 'info'): void {
  for (const line of msg.split(/\r?\n/)) if (line.trim()) a.logs.push({ t: Date.now(), level, msg: line.slice(0, 2_000) });
  if (a.logs.length > 1_500) a.logs.splice(0, a.logs.length - 1_500);
  save();
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'app';
}

function uniqueDir(name: string): string {
  mkdirSync(APPS_DIR, { recursive: true });
  let dir = join(APPS_DIR, slug(name));
  for (let i = 2; existsSync(dir); i++) dir = join(APPS_DIR, `${slug(name)}-${i}`);
  return dir;
}

function exec(cmd: string, args: string[], opts: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<string> {
  return new Promise((ok, fail) => execFile(cmd, args, { cwd: opts.cwd, timeout: opts.timeout ?? 60_000, maxBuffer: 8 * 1024 * 1024, env: opts.env ?? process.env }, (err, stdout, stderr) => (err ? fail(new Error(`${cmd} ${args[0] ?? ''} failed: ${(stderr || err.message).slice(0, 400)}`)) : ok(stdout))));
}

/* ── Stack detection ── */

function readText(p: string): string { try { return readFileSync(p, 'utf8'); } catch { return ''; } }

function sourceFiles(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 4 || out.length > 400) return out;
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', '.venv', 'dist', 'build', '.next', '__pycache__'].includes(d.name)) continue;
    const abs = join(dir, d.name);
    if (d.isDirectory()) sourceFiles(abs, out, depth + 1);
    else if (/\.(m?[jt]sx?|py|html|env\.example)$/.test(d.name) || d.name === '.env.example' || d.name === 'vite.config.ts') out.push(abs);
  }
  return out;
}

const KEY_RE = /(?:process\.env|import\.meta\.env)\.([A-Z][A-Z0-9_]{2,})|os\.(?:environ(?:\.get)?\(|getenv\()\s*["']([A-Z][A-Z0-9_]{2,})|^([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET))=/gm;
const IGNORED_ENV = new Set(['NODE_ENV', 'PORT', 'HOST', 'BASE_URL', 'MODE', 'DEV', 'PROD', 'SSR', 'PUBLIC_URL']);

export function detectStack(dir: string): Stack {
  const pkgPath = join(dir, 'package.json');
  const envKeys = new Set<string>();
  for (const f of sourceFiles(dir)) for (const m of readText(f).matchAll(KEY_RE)) { const k = m[1] ?? m[2] ?? m[3]; if (k && !IGNORED_ENV.has(k)) envKeys.add(k); }
  const keys = [...envKeys].sort();
  if (existsSync(pkgPath)) {
    let pkg: any = {};
    try { pkg = JSON.parse(readText(pkgPath)); } catch { /* invalid package.json */ }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const pm = existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(dir, 'yarn.lock')) ? 'yarn' : 'npm';
    if (deps.next) return { kind: 'next', detail: `Next.js ${deps.next}`, pm, envKeys: keys };
    if (deps.vite) return { kind: 'vite', detail: `Vite ${deps.vite}${deps.react ? ' + React' : ''}`, pm, envKeys: keys };
    if (pkg.scripts?.dev || pkg.scripts?.start) return { kind: 'node', detail: `Node (${pkg.scripts.dev ? 'dev' : 'start'} script)`, pm, envKeys: keys };
  }
  const req = readText(join(dir, 'requirements.txt')) + readText(join(dir, 'pyproject.toml'));
  if (req) {
    const entry = ['streamlit_app.py', 'app.py', 'main.py', 'server.py'].find((f) => existsSync(join(dir, f)));
    const py = /streamlit/i.test(req) ? 'streamlit' : /fastapi/i.test(req) ? 'fastapi' : /flask/i.test(req) ? 'flask' : /gradio/i.test(req) ? 'gradio' : 'plain';
    return { kind: 'python', detail: `Python (${py})`, py, entry, envKeys: keys };
  }
  if (existsSync(join(dir, 'Dockerfile'))) return { kind: 'docker', detail: 'Dockerfile', envKeys: keys };
  if (existsSync(join(dir, 'index.html'))) return { kind: 'static', detail: 'Static site', envKeys: keys };
  const files = readdirSync(dir).filter((f) => !f.startsWith('.'));
  const jsx = files.find((f) => /\.(jsx|tsx)$/.test(f));
  if (jsx && files.filter((f) => /\.(jsx|tsx)$/.test(f)).length === 1) return { kind: 'jsx-artifact', detail: 'Single React component (Claude artifact)', entry: jsx, envKeys: keys };
  const html = files.find((f) => f.endsWith('.html'));
  if (html) return { kind: 'static', detail: `Static page (${html})`, entry: html, envKeys: keys };
  return { kind: 'unknown', detail: 'No package.json, requirements.txt, Dockerfile or HTML found', envKeys: keys };
}

function detectOrigin(dir: string, stack: Stack, hint?: string): Origin {
  if (hint && ['claude', 'ai-studio', 'perplexity', 'antigravity', 'other'].includes(hint)) return hint as Origin;
  const meta = readText(join(dir, 'metadata.json'));
  const vite = readText(join(dir, 'vite.config.ts')) + readText(join(dir, 'vite.config.js'));
  if (/requestFramePermissions|aistudio/i.test(meta) || /GEMINI_API_KEY/.test(vite) || stack.envKeys.includes('GEMINI_API_KEY')) return 'ai-studio';
  if (stack.kind === 'jsx-artifact' || stack.envKeys.includes('ANTHROPIC_API_KEY')) return 'claude';
  if (stack.envKeys.some((k) => /PERPLEXITY|PPLX/.test(k))) return 'perplexity';
  if (existsSync(join(dir, '.antigravity')) || existsSync(join(dir, 'AGENTS.md'))) return 'antigravity';
  return 'other';
}

/* ── Import ── */

const LINK_HELP: [RegExp, string][] = [
  [/claude\.ai\/(public\/)?artifacts?|claude\.site/i, 'Claude artifact links can only be opened in a browser. Open the artifact, use Download (or Copy and save the code as App.jsx or index.html), then import that file in a zip or folder.'],
  [/aistudio\.google\.com/i, 'Google AI Studio share links are not downloadable from a server. In AI Studio, open the app and use Download app (zip) or Save to GitHub, then import the zip or the repository.'],
  [/perplexity\.ai/i, 'Perplexity pages and Spaces do not expose source code. For a Perplexity-powered app, import its code (zip, folder or GitHub), and add PERPLEXITY_API_KEY under Environment so it and the IDE can call Sonar.'],
  [/antigravity/i, 'Antigravity projects are folders on your computer. Import the project folder, or push it to GitHub and import the repository.'],
];

export interface ImportInput { type: 'github' | 'zip' | 'folder' | 'link'; url?: string; path?: string; zip?: { name: string; data: string }; name?: string; origin?: string }

export async function importApp(input: ImportInput): Promise<App> {
  let dir: string; let managed = true; let name = input.name?.trim() || '';
  if (input.type === 'link') {
    const url = String(input.url ?? '');
    const help = LINK_HELP.find(([re]) => re.test(url));
    if (/^https:\/\/github\.com\//.test(url)) return importApp({ ...input, type: 'github' });
    throw new Error(help ? help[1] : 'Paste a GitHub repository link, or import a zip or folder.');
  }
  if (input.type === 'github') {
    const url = String(input.url ?? '').trim().replace(/\/$/, '');
    const m = url.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([\w./-]+))?$/);
    if (!m) throw new Error('Use a repository URL like https://github.com/owner/repo');
    name ||= m[2];
    dir = uniqueDir(name);
    const args = ['clone', '--depth', '1', ...(m[3] ? ['--branch', m[3]] : []), `https://github.com/${m[1]}/${m[2]}.git`, dir];
    await exec('git', args, { timeout: 300_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  } else if (input.type === 'zip') {
    const z = input.zip;
    if (!z?.data) throw new Error('Choose a zip file.');
    const buf = Buffer.from(z.data, 'base64');
    if (buf.length > MAX_ZIP_BYTES) throw new Error('The zip is larger than 80 MB.');
    name ||= z.name.replace(/\.zip$/i, '');
    dir = uniqueDir(name);
    extractZip(buf, dir);
  } else {
    const p = String(input.path ?? '').trim().replace(/^~(?=$|\/)/, process.env.HOME ?? '~');
    if (!p || !isAbsolute(p)) throw new Error('Enter the full path of the project folder.');
    if (!existsSync(p) || !statSync(p).isDirectory()) throw new Error(`Folder not found: ${p}`);
    dir = resolve(p);
    managed = false;
    name ||= dir.split(sep).pop() ?? 'app';
  }
  const stack = detectStack(dir);
  if (stack.kind === 'jsx-artifact') writeArtifactHost(dir, stack.entry!);
  const app: App = {
    id: `app_${randomBytes(4).toString('hex')}`, name, origin: detectOrigin(dir, stack, input.origin),
    source: { type: input.type, ref: input.type === 'zip' ? input.zip!.name : input.type === 'folder' ? dir : String(input.url) },
    dir, managed, stack, status: 'stopped', createdAt: Date.now(), logs: [],
  };
  log(app, `Imported from ${app.source.type}: ${app.source.ref}`);
  log(app, `Detected ${stack.detail}${stack.envKeys.length ? ` · uses ${stack.envKeys.join(', ')}` : ''}`);
  apps.unshift(app);
  save();
  return app;
}

function extractZip(buf: Buffer, dest: string): void {
  const zip = new AdmZip(buf);
  const entries = zip.getEntries().filter((e) => !e.isDirectory && !/(^|\/)(__MACOSX|node_modules|\.git)\//.test(e.entryName));
  if (!entries.length) throw new Error('The zip is empty.');
  const tops = new Set(entries.map((e) => e.entryName.split('/')[0]));
  const strip = tops.size === 1 && entries.every((e) => e.entryName.includes('/')) ? `${[...tops][0]}/` : '';
  mkdirSync(dest, { recursive: true });
  let total = 0;
  for (const e of entries) {
    const rel = normalize(e.entryName.slice(strip.length));
    const target = resolve(dest, rel);
    if (!rel || isAbsolute(rel) || !target.startsWith(dest + sep)) throw new Error(`Unsafe path in zip: ${e.entryName}`);
    const data = e.getData();
    total += data.length;
    if (total > 400 * 1024 * 1024) throw new Error('The zip expands to more than 400 MB.');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

// Claude React artifacts are a single component; this page loads it with an import map and Babel.
function writeArtifactHost(dir: string, entry: string): void {
  if (existsSync(join(dir, 'index.html'))) return;
  writeFileSync(join(dir, 'index.html'), `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Artifact</title>
<script src="https://cdn.tailwindcss.com/3.4.17"></script>
<script src="https://unpkg.com/@babel/standalone@7.26.4/babel.min.js"></script>
<script type="importmap">{"imports":{"react":"https://esm.sh/react@18.3.1","react/":"https://esm.sh/react@18.3.1/","react-dom":"https://esm.sh/react-dom@18.3.1","react-dom/client":"https://esm.sh/react-dom@18.3.1/client","lucide-react":"https://esm.sh/lucide-react@0.460.0?external=react","recharts":"https://esm.sh/recharts@2.13.3?external=react,react-dom"}}</script>
</head><body><div id="root"></div>
<script type="module">
const src = await (await fetch('./${entry}')).text();
const { code } = Babel.transform(src, { filename: '${entry}', presets: [['react', { runtime: 'automatic', importSource: 'https://esm.sh/react@18.3.1' }], 'typescript'], sourceType: 'module' });
const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
const mod = await import(url);
const { createRoot } = await import('react-dom/client');
const React = await import('react');
createRoot(document.getElementById('root')).render(React.createElement(mod.default));
</script></body></html>
`);
}

/* ── Run ── */

function freePort(): Promise<number> {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.once('error', fail);
    s.listen(0, '127.0.0.1', () => { const a = s.address(); const p = typeof a === 'object' && a ? a.port : 0; s.close(() => ok(p)); });
  });
}

const KEY_ALIASES: Record<string, string[]> = {
  GEMINI_API_KEY: ['GEMINI_API_KEY', 'API_KEY', 'GOOGLE_API_KEY', 'VITE_GEMINI_API_KEY', 'NEXT_PUBLIC_GEMINI_API_KEY'],
  ANTHROPIC_API_KEY: ['ANTHROPIC_API_KEY', 'CLAUDE_API_KEY', 'VITE_ANTHROPIC_API_KEY'],
  OPENAI_API_KEY: ['OPENAI_API_KEY', 'VITE_OPENAI_API_KEY'],
  PERPLEXITY_API_KEY: ['PERPLEXITY_API_KEY', 'PPLX_API_KEY', 'VITE_PERPLEXITY_API_KEY'],
};

function appEnvFile(a: App): string { return join(ENV_DIR, `${a.id}.env`); }

export function appEnv(a: App): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [src, aliases] of Object.entries(KEY_ALIASES)) {
    const v = envValue(src);
    if (!v) continue;
    for (const k of aliases) if (a.stack.envKeys.includes(k) || k === src) out[k] = v;
  }
  for (const line of readText(appEnvFile(a)).split('\n')) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export function setAppEnv(id: string, vars: Record<string, string>): string[] {
  const a = getApp(id);
  if (!a) throw new Error('App not found');
  const current: Record<string, string> = {};
  for (const line of readText(appEnvFile(a)).split('\n')) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) current[m[1]] = m[2];
  }
  for (const [k, v] of Object.entries(vars)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid variable name ${k}`);
    if (/[\r\n]/.test(String(v))) throw new Error(`Value for ${k} cannot contain line breaks`);
    if (v === '') delete current[k];
    else current[k] = String(v);
  }
  mkdirSync(ENV_DIR, { recursive: true });
  writeFileSync(appEnvFile(a), Object.entries(current).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
  return Object.keys(current);
}

function startCommand(a: App, port: number, host: string): { install?: string; cmd: string } {
  const s = a.stack;
  const pm = s.pm ?? 'npm';
  const install = pm === 'pnpm' ? 'pnpm install' : pm === 'yarn' ? 'yarn install' : 'npm install --no-audit --no-fund';
  const run = (script: string, extra: string) => (pm === 'npm' ? `npm run ${script} -- ${extra}` : `${pm} ${script} ${extra}`);
  const pkg = (() => { try { return JSON.parse(readText(join(a.dir, 'package.json'))); } catch { return {}; } })();
  switch (s.kind) {
    case 'vite': return { install, cmd: run(pkg.scripts?.dev ? 'dev' : 'start', `--host ${host} --port ${port} --strictPort`) };
    case 'next': return { install, cmd: run('dev', `-p ${port} -H ${host}`) };
    case 'node': return { install, cmd: `${pm === 'npm' ? 'npm run' : pm} ${pkg.scripts?.dev ? 'dev' : 'start'}` };
    case 'python': {
      const venv = `python3 -m venv .venv && . .venv/bin/activate && pip install -q ${existsSync(join(a.dir, 'requirements.txt')) ? '-r requirements.txt' : '.'}`;
      const entry = s.entry ?? 'app.py';
      const cmd = s.py === 'streamlit' ? `streamlit run ${entry} --server.port ${port} --server.address ${host} --server.headless true`
        : s.py === 'fastapi' ? `uvicorn ${entry.replace(/\.py$/, '')}:app --host ${host} --port ${port}`
          : s.py === 'flask' ? `flask --app ${entry} run --host ${host} --port ${port}`
            : `python ${entry}`;
      return { install: venv, cmd: `. .venv/bin/activate && ${cmd}` };
    }
    default: return { cmd: '' };
  }
}

const STATIC_SERVER = `const http=require('http'),fs=require('fs'),path=require('path');const root=path.resolve(process.argv[2]);const port=+process.argv[3];const types={'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.jsx':'text/plain','.tsx':'text/plain','.css':'text/css','.json':'application/json','.svg':'image/svg+xml','.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp','.ico':'image/x-icon','.woff2':'font/woff2'};http.createServer((q,r)=>{let p=decodeURIComponent(q.url.split('?')[0]);let f=path.resolve(root,'.'+p);if(!f.startsWith(root)){r.writeHead(403);return r.end();}if(fs.existsSync(f)&&fs.statSync(f).isDirectory())f=path.join(f,'index.html');if(!fs.existsSync(f)){f=path.join(root,'index.html');if(!fs.existsSync(f)){r.writeHead(404);return r.end('not found');}}r.writeHead(200,{'Content-Type':types[path.extname(f)]||'application/octet-stream'});fs.createReadStream(f).pipe(r);}).listen(port,'127.0.0.1');`;

function staticServerPath(): string {
  const p = join(DATA_DIR, 'runner', 'static-server.js');
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, STATIC_SERVER);
  return p;
}

function attach(a: App, child: ChildProcess): void {
  procs.set(a.id, child);
  child.stdout?.on('data', (b: Buffer) => log(a, b.toString()));
  child.stderr?.on('data', (b: Buffer) => log(a, b.toString(), /error|fail/i.test(b.toString()) ? 'error' : 'info'));
  child.on('exit', (code, signal) => {
    if (procs.get(a.id) === child) procs.delete(a.id);
    log(a, `Process exited (${signal ?? `code ${code}`})`, code && !signal ? 'error' : 'info');
    if (a.status !== 'stopped') { a.status = code && !signal ? 'error' : 'stopped'; a.error = code && !signal ? `Exited with code ${code}` : undefined; a.url = undefined; save(); }
  });
}

async function waitForHttp(a: App, port: number, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (a.status === 'stopped' || a.status === 'error') return false;
    try { const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) }); if (r.status < 500) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return false;
}

function spawnShell(a: App, script: string, env: NodeJS.ProcessEnv): ChildProcess {
  const win = process.platform === 'win32';
  return spawn(win ? 'cmd.exe' : 'sh', win ? ['/d', '/s', '/c', script] : ['-c', script], { cwd: a.dir, env, detached: !win, stdio: ['ignore', 'pipe', 'pipe'] });
}

// Apps run only as local processes on this computer, started by a click. No containers,
// virtual machines or remote hosts are used.
export async function runApp(id: string): Promise<App> {
  const a = getApp(id);
  if (!a) throw new Error('App not found');
  if (procs.has(id) || a.status === 'running' || a.status === 'installing' || a.status === 'starting') throw new Error('The app is already running.');
  if (a.stack.kind === 'unknown') throw new Error('No runnable project found. Add a package.json, requirements.txt or index.html.');
  if (a.stack.kind === 'docker') throw new Error('This app only has a Dockerfile. Containers are not used here; add a package.json, requirements.txt or index.html so it can run as a local process.');
  const port = await freePort();
  const env = { ...process.env, ...appEnv(a), PORT: String(port), HOST: '127.0.0.1', BROWSER: 'none' };
  a.port = port; a.error = undefined;
  a.status = 'starting';
  save();

  if (a.stack.kind === 'static' || a.stack.kind === 'jsx-artifact') {
    attach(a, spawn(process.execPath, [staticServerPath(), a.dir, String(port)], { stdio: ['ignore', 'pipe', 'pipe'] }));
    log(a, `Serving ${a.dir} on port ${port}`);
  } else {
    const { install, cmd } = startCommand(a, port, '127.0.0.1');
    const needsInstall = install && (a.stack.kind === 'python' ? !existsSync(join(a.dir, '.venv')) : !existsSync(join(a.dir, 'node_modules')));
    if (needsInstall) {
      a.status = 'installing';
      log(a, `Installing dependencies: ${install}`);
    }
    attach(a, spawnShell(a, `${needsInstall ? `${install} && ` : ''}${cmd}`, env));
    log(a, `Starting: ${cmd}`);
  }
  void (async () => {
    const ok = await waitForHttp(a, port, 600_000);
    if (ok) { a.status = 'running'; a.url = `http://localhost:${port}`; log(a, `Ready at ${a.url}`); }
    else if (a.status !== 'stopped') { a.status = 'error'; a.error = a.error ?? 'The app did not respond on its port. Check the logs.'; }
    save();
  })();
  return a;
}

function killTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => undefined);
  else { try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); } }
}

export async function stopApp(id: string): Promise<App> {
  const a = getApp(id);
  if (!a) throw new Error('App not found');
  a.status = 'stopped';
  a.url = undefined;
  const child = procs.get(id);
  if (child) killTree(child);
  procs.delete(id);
  log(a, 'Stopped');
  save();
  return a;
}

export function listApps() { return apps.map(({ logs, ...a }) => ({ ...a, logCount: logs.length })); }
export function getApp(id: string) { return apps.find((a) => a.id === id); }

export function updateApp(id: string, patch: { name?: string; origin?: string }): App {
  const a = getApp(id);
  if (!a) throw new Error('App not found');
  if (patch.name) a.name = patch.name.slice(0, 80);
  if (patch.origin && ['claude', 'ai-studio', 'perplexity', 'antigravity', 'other'].includes(patch.origin)) a.origin = patch.origin as Origin;
  save();
  return a;
}

export async function removeApp(id: string): Promise<void> {
  const a = getApp(id);
  if (!a) throw new Error('App not found');
  if (procs.has(id) || a.status === 'running') await stopApp(id);
  if (a.managed && a.dir.startsWith(APPS_DIR + sep)) rmSync(a.dir, { recursive: true, force: true });
  rmSync(appEnvFile(a), { force: true });
  apps = apps.filter((x) => x.id !== id);
  save();
}

export function redetect(id: string): App {
  const a = getApp(id);
  if (!a) throw new Error('App not found');
  a.stack = detectStack(a.dir);
  save();
  return a;
}

export function stopAllApps(): void {
  // Runs during process exit: every app the person started stops with the IDE.
  for (const child of procs.values()) killTree(child);
}
