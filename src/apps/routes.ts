import { Router, type Request, type Response } from 'express';
import { getApp, importApp, listApps, redetect, removeApp, runApp, setAppEnv, stopApp, updateApp, appEnv } from './apps.js';
import { readNote, searchNotes, vaultStatus, buildIndex } from '../knowledge/obsidian.js';
import { describe } from '../llm/index.js';

type Handler = (req: Request, res: Response) => unknown | Promise<unknown>;
const h = (fn: Handler) => async (req: Request, res: Response) => {
  try {
    const out = await fn(req, res);
    if (!res.headersSent) res.json(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(/not found/i.test(msg) ? 404 : 400).json({ error: msg });
  }
};

export const appsRouter = Router();
appsRouter.get('/', h(() => ({ apps: listApps() })));
appsRouter.post('/import', h((req) => importApp(req.body ?? {})));
appsRouter.get('/:id', h((req) => {
  const a = getApp(req.params.id);
  if (!a) throw new Error('App not found');
  return { ...a, envNames: Object.keys(appEnv(a)) };
}));
appsRouter.post('/:id/run', h((req) => runApp(req.params.id)));
appsRouter.post('/:id/stop', h((req) => stopApp(req.params.id)));
appsRouter.post('/:id/redetect', h((req) => redetect(req.params.id)));
appsRouter.put('/:id', h((req) => updateApp(req.params.id, req.body ?? {})));
appsRouter.put('/:id/env', h((req) => ({ saved: setAppEnv(req.params.id, req.body?.vars ?? {}) })));
appsRouter.delete('/:id', h(async (req) => { await removeApp(req.params.id); return { deleted: true }; }));

export const knowledgeRouter = Router();
knowledgeRouter.get('/obsidian', h(() => vaultStatus()));
knowledgeRouter.post('/obsidian/reindex', h(() => { buildIndex(true); return vaultStatus(); }));
knowledgeRouter.get('/obsidian/search', h((req) => searchNotes(String(req.query.q ?? ''), Math.min(30, Number(req.query.limit) || 10))));
knowledgeRouter.get('/obsidian/note', h((req) => readNote(String(req.query.path ?? ''))));

export const connectionsRouter = Router();
connectionsRouter.get('/', h(async () => {
  const llm = await describe();
  const pick = (id: string) => llm.providers.find((p) => p.id === id);
  return {
    models: ['anthropic', 'google', 'perplexity', 'lmstudio', 'ollama', 'openai'].map((id) => pick(id)).filter(Boolean).map((p) => ({ id: p!.id, label: p!.label, configured: p!.configured, local: p!.local, keyEnv: p!.keyEnv, models: p!.models.length })),
    obsidian: vaultStatus(),
    apps: listApps().length,
  };
}));
