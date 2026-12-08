import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, resolve, sep } from 'path';
import { envValue } from '../llm/catalog.js';

// Read-only connector for an Obsidian vault on this machine (OBSIDIAN_VAULT_PATH).

export interface NoteMeta { path: string; title: string; tags: string[]; links: string[]; headings: string[]; mtime: number; bytes: number }
interface Indexed extends NoteMeta { words: string[] }

const MAX_NOTE_BYTES = 400_000;
const MAX_NOTES = 20_000;
let index: { root: string; at: number; notes: Indexed[] } | null = null;

export function vaultPath(): string | null {
  const p = envValue('OBSIDIAN_VAULT_PATH');
  return p ? resolve(p.replace(/^~(?=$|\/)/, process.env.HOME ?? '~')) : null;
}

function tokenize(s: string): string[] {
  return s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length > 1);
}

function parseNote(text: string, file: string): Omit<NoteMeta, 'path' | 'mtime' | 'bytes'> & { body: string } {
  let body = text;
  const tags = new Set<string>();
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  let title = file.split('/').pop()!.replace(/\.md$/i, '');
  if (fm) {
    body = text.slice(fm[0].length);
    for (const line of fm[1].split('\n')) {
      const m = line.match(/^(\w[\w-]*):\s*(.*)$/);
      if (!m) { const item = line.match(/^\s*-\s*(.+)$/); if (item && /tags?/.test(fm[1])) tags.add(item[1].replace(/^#/, '').trim()); continue; }
      if (m[1] === 'title' && m[2]) title = m[2].replace(/^["']|["']$/g, '');
      if ((m[1] === 'tags' || m[1] === 'tag') && m[2]) m[2].replace(/[[\]]/g, '').split(/[,\s]+/).filter(Boolean).forEach((t) => tags.add(t.replace(/^#/, '')));
    }
  }
  for (const m of body.matchAll(/(?:^|\s)#([\p{L}\p{N}_/-]+)/gu)) tags.add(m[1]);
  const links = [...new Set([...body.matchAll(/\[\[([^\]|#]+)(?:[#|][^\]]*)?\]\]/g)].map((m) => m[1].trim()))];
  const headings = [...body.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1].trim()).slice(0, 50);
  return { title, tags: [...tags], links, headings, body };
}

function walk(root: string, dir: string, out: string[]): void {
  if (out.length >= MAX_NOTES) return;
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    if (d.name.startsWith('.') || d.name === 'node_modules') continue;
    const abs = join(dir, d.name);
    if (d.isDirectory()) walk(root, abs, out);
    else if (d.name.toLowerCase().endsWith('.md')) out.push(abs);
  }
}

export function buildIndex(force = false): { root: string; notes: Indexed[] } {
  const root = vaultPath();
  if (!root) throw new Error('Set OBSIDIAN_VAULT_PATH under Environment to the folder of your Obsidian vault.');
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Vault folder not found: ${root}`);
  if (!force && index && index.root === root && Date.now() - index.at < 60_000) return index;
  const files: string[] = [];
  walk(root, root, files);
  const notes: Indexed[] = [];
  for (const abs of files) {
    const st = statSync(abs);
    if (st.size > MAX_NOTE_BYTES) continue;
    const rel = relative(root, abs).split(sep).join('/');
    const p = parseNote(readFileSync(abs, 'utf8'), rel);
    notes.push({ path: rel, title: p.title, tags: p.tags, links: p.links, headings: p.headings, mtime: st.mtimeMs, bytes: st.size, words: tokenize(`${p.title} ${p.title} ${p.headings.join(' ')} ${p.tags.join(' ')} ${p.body}`) });
  }
  index = { root, at: Date.now(), notes };
  return index;
}

export function vaultStatus() {
  const root = vaultPath();
  if (!root) return { configured: false, root: null, notes: 0, tags: 0 };
  try {
    const idx = buildIndex();
    const tags = new Set(idx.notes.flatMap((n) => n.tags));
    return { configured: true, root, notes: idx.notes.length, tags: tags.size, newest: Math.max(0, ...idx.notes.map((n) => n.mtime)) };
  } catch (err) {
    return { configured: true, root, notes: 0, tags: 0, error: err instanceof Error ? err.message : String(err) };
  }
}

export function searchNotes(query: string, limit = 8): (NoteMeta & { score: number; snippet: string })[] {
  const { root, notes } = buildIndex();
  const q = tokenize(query);
  const tagQ = [...query.matchAll(/#([\p{L}\p{N}_/-]+)/gu)].map((m) => m[1].toLowerCase());
  if (!q.length) return [];
  const df = new Map<string, number>();
  for (const n of notes) for (const w of new Set(n.words)) if (q.includes(w)) df.set(w, (df.get(w) ?? 0) + 1);
  const avg = notes.reduce((t, n) => t + n.words.length, 0) / Math.max(1, notes.length);
  return notes.map((n) => {
    let score = 0;
    for (const term of q) {
      const tf = n.words.filter((w) => w === term).length;
      if (!tf) continue;
      const idf = Math.log(1 + (notes.length - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
      score += idf * ((tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (n.words.length / avg))));
    }
    if (tagQ.length && tagQ.every((t) => n.tags.map((x) => x.toLowerCase()).includes(t))) score += 5;
    return { n, score };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit).map(({ n, score }) => {
    const text = readFileSync(join(root, n.path), 'utf8');
    const lower = text.toLowerCase();
    const at = Math.max(0, ...q.map((t) => lower.indexOf(t)).filter((i) => i >= 0).slice(0, 1));
    const { words, ...meta } = n;
    return { ...meta, score: Math.round(score * 100) / 100, snippet: text.slice(Math.max(0, at - 120), at + 280).replace(/\s+/g, ' ').trim() };
  });
}

export function readNote(path: string): { path: string; title: string; content: string; tags: string[]; links: string[]; backlinks: string[] } {
  const { root, notes } = buildIndex();
  const abs = resolve(root, path);
  if (!abs.startsWith(root + sep) || !abs.toLowerCase().endsWith('.md') || !existsSync(abs)) throw new Error(`Note not found: ${path}`);
  const rel = relative(root, abs).split(sep).join('/');
  const meta = notes.find((n) => n.path === rel);
  const name = rel.split('/').pop()!.replace(/\.md$/i, '');
  return {
    path: rel, title: meta?.title ?? name, content: readFileSync(abs, 'utf8').slice(0, MAX_NOTE_BYTES), tags: meta?.tags ?? [], links: meta?.links ?? [],
    backlinks: notes.filter((n) => n.links.some((l) => l === name || l === rel.replace(/\.md$/i, ''))).map((n) => n.path).slice(0, 50),
  };
}
