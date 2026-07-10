import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Indexer } from './lib/indexer.mjs';
import { search } from './lib/search.mjs';
import { resumeSession } from './lib/resume.mjs';
import { getConfig, getProjectStats } from './lib/config.mjs';
import { Labeller } from './lib/labels.mjs';
import { readFullMessage } from './lib/extract.mjs';
import { readLiveSessions } from './lib/scan.mjs';
import { log } from './lib/util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 7778;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CACHE_DIR = path.join(__dirname, 'cache');

const indexer = new Indexer(CACHE_DIR);
const labeller = new Labeller(CACHE_DIR);
indexer.onNewSessions = (sessions) => labeller.enqueue(sessions);

function sessionSummary(d) {
  const label = labeller.labelOf(d.sessionId);
  const proj = projectStats.get(d.sessionId);
  const retentionDays = cachedRetentionDays;
  const expiresAt = new Date(new Date(d.meta.endedAt).getTime() + retentionDays * 86400_000).toISOString();
  return {
    sessionId: d.sessionId,
    title: d.meta.title,
    firstPrompt: d.meta.firstPrompt,
    lastPrompt: d.meta.lastPrompt,
    cwd: d.meta.cwd,
    projectSlug: d.projectSlug,
    gitBranch: d.meta.gitBranch,
    startedAt: d.meta.startedAt,
    endedAt: d.meta.endedAt,
    counts: d.meta.counts,
    models: d.meta.models,
    usage: d.meta.usage,
    messageCount: d.messageCount,
    category: label ? label.category : null,
    tag: label ? label.tag : null,
    confidence: label ? label.confidence : null,
    live: indexer.live.has(d.sessionId),
    expiresAt,
    lastCost: proj ? proj.lastCost : null,
    subagentCount: subagentCounts.get(d.sessionId) || 0,
  };
}

let projectStats = new Map();
let subagentCounts = new Map();
let cachedRetentionDays = 30;
function recomputeDerived() {
  projectStats = getProjectStats();
  subagentCounts = new Map();
  for (const d of indexer.docsMeta.values()) {
    if (d.kind === 'subagent') {
      subagentCounts.set(d.parentSessionId, (subagentCounts.get(d.parentSessionId) || 0) + 1);
    }
  }
  try {
    cachedRetentionDays = getConfig(indexer).retentionDays;
  } catch {}
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10_240) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/api/sessions') {
      const sessions = indexer.sessions().map(sessionSummary);
      sessions.sort((a, b) => (b.endedAt || '').localeCompare(a.endedAt || ''));
      return sendJSON(res, 200, { generatedAt: new Date().toISOString(), home: os.homedir(), labelStatus: labeller.status, sessions });
    }
    if (p.startsWith('/api/session/')) {
      const parts = p.split('/').filter(Boolean); // api, session, :id, ...
      const id = parts[2];
      const d = indexer.docsMeta.get(id);
      if (!d || d.kind !== 'session') return sendJSON(res, 404, { error: 'unknown session' });
      if (parts.length === 3) {
        return sendJSON(res, 200, {
          ...sessionSummary(d),
          subagents: indexer.subagentsOf(id).map((s) => ({
            docId: s.docId,
            agentType: s.agentMeta?.agentType,
            description: s.agentMeta?.description,
            spawnDepth: s.agentMeta?.spawnDepth,
            messageCount: s.messageCount,
          })),
        });
      }
      if (parts[3] === 'messages') {
        const docId = url.searchParams.get('doc') || id;
        const target = indexer.docsMeta.get(docId);
        if (!target || target.sessionId !== id) return sendJSON(res, 404, { error: 'unknown doc' });
        const doc = indexer.loadDoc(docId);
        if (!doc) return sendJSON(res, 404, { error: 'doc cache missing' });
        const total = doc.messages.length;
        const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10), 200);
        let offset = url.searchParams.get('offset');
        offset = offset === null || offset === 'tail' ? Math.max(0, total - limit) : Math.max(0, parseInt(offset, 10) || 0);
        return sendJSON(res, 200, { total, offset, messages: doc.messages.slice(offset, offset + limit) });
      }
      if (parts[3] === 'message' && parts[5] === 'full') {
        const docId = url.searchParams.get('doc') || id;
        const target = indexer.docsMeta.get(docId);
        if (!target || target.sessionId !== id) return sendJSON(res, 404, { error: 'unknown doc' });
        const doc = indexer.loadDoc(docId);
        const m = doc?.messages[parseInt(parts[4], 10)];
        if (!m) return sendJSON(res, 404, { error: 'unknown message' });
        return sendJSON(res, 200, readFullMessage(target.filePath, m.lineOffset, m.lineLength));
      }
      return sendJSON(res, 404, { error: 'not found' });
    }
    if (p === '/api/search') {
      const q = url.searchParams.get('q') || '';
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10), 50);
      const out = search(indexer, q, { limit });
      const results = out.results
        .map((r) => {
          const d = indexer.docsMeta.get(r.sessionId);
          return d ? { session: sessionSummary(d), score: r.score, matchedIn: r.matchedIn, snippets: r.snippets } : null;
        })
        .filter(Boolean);
      return sendJSON(res, 200, { tookMs: out.tookMs, total: out.total, results });
    }
    if (p === '/api/resume' && req.method === 'POST') {
      const body = await readBody(req);
      return resumeSession(indexer, body, ({ status, body: b }) => sendJSON(res, status, b));
    }
    if (p === '/api/live') {
      indexer.live = readLiveSessions();
      return sendJSON(res, 200, { sessions: [...indexer.live.values()] });
    }
    if (p === '/api/config') {
      return sendJSON(res, 200, getConfig(indexer));
    }
    if (p === '/api/labels/status') {
      return sendJSON(res, 200, labeller.status);
    }
    if (p === '/api/relabel' && req.method === 'POST') {
      const body = await readBody(req);
      const targets = body.sessionId
        ? indexer.sessions().filter((s) => s.sessionId === body.sessionId)
        : indexer.sessions();
      const n = labeller.enqueue(targets, { force: true });
      return sendJSON(res, 202, { enqueued: n });
    }
    if (p === '/api/refresh' && req.method === 'POST') {
      refreshNow();
      return sendJSON(res, 202, { ok: true });
    }
    // static
    let file = p === '/' ? '/index.html' : p;
    const resolved = path.normalize(path.join(PUBLIC_DIR, file));
    if (!resolved.startsWith(PUBLIC_DIR)) return sendJSON(res, 403, { error: 'forbidden' });
    if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(resolved)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(resolved).pipe(res);
    }
    return sendJSON(res, 404, { error: 'not found' });
  } catch (e) {
    return sendJSON(res, 500, { error: e.message });
  }
});

let refreshing = false;
async function refreshNow(opts) {
  if (refreshing) return;
  refreshing = true;
  try {
    await indexer.refresh(opts);
    recomputeDerived();
  } catch (e) {
    log('refresh error:', e.message);
  } finally {
    refreshing = false;
  }
}

const indexOnly = process.argv.includes('--index-only');
const t0 = Date.now();
await refreshNow();
log(`ready: ${indexer.sessions().length} sessions, ${indexer.docsMeta.size} docs, ${indexer.postings.size} terms, heap ${(process.memoryUsage().heapUsed / 1048576) | 0}MB, ${Date.now() - t0}ms`);

if (indexOnly) {
  process.exit(0);
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} already in use — is another instance running?`);
    process.exit(1);
  }
  throw e;
});
server.listen(PORT, '127.0.0.1', () => log(`claude-session-browser on http://127.0.0.1:${PORT}`));

setInterval(() => refreshNow(), 15_000);
setTimeout(() => {
  if (!process.argv.includes('--no-labels')) labeller.enqueue(indexer.sessions());
}, 5_000);
