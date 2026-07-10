import fs from 'node:fs';
import path from 'node:path';
import { scanSessions, readLiveSessions } from './scan.mjs';
import { extractDoc } from './extract.mjs';
import { atomicWriteJSON, readJSON, log } from './util.mjs';

const LIVE_REEXTRACT_COOLDOWN_MS = 60_000;

// Owns the cache dir (manifest + per-doc JSON) and the in-memory inverted
// index. Extraction is the expensive tier (cached by mtime+size); the index
// is rebuilt from cached tf maps on any change (<1s for ~320 docs).
export class Indexer {
  constructor(cacheDir) {
    this.cacheDir = cacheDir;
    this.docsDir = path.join(cacheDir, 'docs');
    this.manifestPath = path.join(cacheDir, 'manifest.json');
    this.manifest = readJSON(this.manifestPath, {}); // filePath -> {mtimeMs,size,docId,extractedAt}
    this.docsMeta = new Map(); // docId -> {kind, sessionId, parentSessionId, projectSlug, agentMeta, meta, len, filePath, messageCount}
    this.postings = new Map(); // token -> Array<[docId, tf]>
    this.avgLen = 1;
    this.live = new Map();
    this.docCache = new Map(); // small LRU of full docs for snippets/transcripts
    this.onNewSessions = null; // hook for the label queue
  }

  docPath(docId) {
    return path.join(this.docsDir, docId.replace('/', '__') + '.json');
  }

  loadDoc(docId) {
    if (this.docCache.has(docId)) {
      const v = this.docCache.get(docId);
      this.docCache.delete(docId);
      this.docCache.set(docId, v); // refresh LRU position
      return v;
    }
    const doc = readJSON(this.docPath(docId));
    if (doc) {
      this.docCache.set(docId, doc);
      if (this.docCache.size > 12) this.docCache.delete(this.docCache.keys().next().value);
    }
    return doc;
  }

  async refresh({ force = false } = {}) {
    const t0 = Date.now();
    const scanned = scanSessions();
    this.live = readLiveSessions();
    const seen = new Set();
    const changed = [];
    for (const s of scanned) {
      seen.add(s.filePath);
      const m = this.manifest[s.filePath];
      const dirty = !m || m.mtimeMs !== s.mtimeMs || m.size !== s.size;
      if (!dirty && !force) continue;
      // A live session's file grows every few seconds; don't re-parse a
      // 20MB file on every poll.
      if (m && this.live.has(s.sessionId) && Date.now() - (m.extractedAt || 0) < LIVE_REEXTRACT_COOLDOWN_MS && !force) {
        continue;
      }
      changed.push(s);
    }
    // Drop docs whose files vanished (retention cleanup).
    const removed = [];
    for (const fp of Object.keys(this.manifest)) {
      if (!seen.has(fp)) {
        removed.push(this.manifest[fp].docId);
        try { fs.unlinkSync(this.docPath(this.manifest[fp].docId)); } catch {}
        delete this.manifest[fp];
      }
    }

    let n = 0;
    const newSessions = [];
    for (const s of changed) {
      try {
        const doc = await extractDoc(s);
        atomicWriteJSON(this.docPath(s.docId), doc);
        const isNew = !this.manifest[s.filePath];
        this.manifest[s.filePath] = { mtimeMs: s.mtimeMs, size: s.size, docId: s.docId, extractedAt: Date.now() };
        this.docCache.delete(s.docId);
        if (doc.kind === 'session') newSessions.push(doc);
        if (isNew && doc.kind === 'session') log(`extracted new session ${s.docId.slice(0, 8)} "${doc.meta.title || ''}"`);
        n++;
        if (changed.length > 5 && n % 20 === 0) log(`extracted ${n}/${changed.length}...`);
      } catch (e) {
        log(`extract failed for ${s.filePath}: ${e.message}`);
      }
    }
    if (n || removed.length || this.docsMeta.size === 0) {
      atomicWriteJSON(this.manifestPath, this.manifest);
      this.rebuildIndex(scanned);
      log(`refresh: ${n} extracted, ${removed.length} removed, ${this.docsMeta.size} docs, ${this.postings.size} terms, ${Date.now() - t0}ms`);
    }
    if (newSessions.length && this.onNewSessions) this.onNewSessions(newSessions);
    return { extracted: n, removed: removed.length };
  }

  // Merge all cached per-doc tf maps into one in-memory inverted index.
  rebuildIndex(scanned) {
    this.docsMeta.clear();
    this.postings.clear();
    let totalLen = 0;
    const byPath = new Map(scanned.map((s) => [s.filePath, s]));
    for (const [fp, m] of Object.entries(this.manifest)) {
      const doc = this.loadIndexStub(m.docId);
      if (!doc) continue;
      const scanEntry = byPath.get(fp);
      this.docsMeta.set(m.docId, {
        docId: m.docId,
        kind: doc.kind,
        sessionId: doc.sessionId,
        parentSessionId: doc.parentSessionId,
        projectSlug: doc.projectSlug,
        agentMeta: doc.agentMeta,
        meta: doc.meta,
        len: doc.len,
        messageCount: doc.messageCount,
        filePath: scanEntry ? scanEntry.filePath : fp,
      });
      totalLen += doc.len || 0;
      for (const [tok, tf] of Object.entries(doc.tf || {})) {
        let arr = this.postings.get(tok);
        if (!arr) this.postings.set(tok, (arr = []));
        arr.push([m.docId, tf]);
      }
    }
    this.avgLen = this.docsMeta.size ? totalLen / this.docsMeta.size : 1;
    // stubs cached separately from full docs; free them
    this.stubCache = null;
  }

  // Read only what the index needs (tf, len, meta) — cached in a transient
  // map during rebuild to avoid re-reading docs for docsMeta.
  loadIndexStub(docId) {
    const doc = readJSON(this.docPath(docId));
    if (!doc) return null;
    return {
      kind: doc.kind,
      sessionId: doc.sessionId,
      parentSessionId: doc.parentSessionId,
      projectSlug: doc.projectSlug,
      agentMeta: doc.agentMeta,
      meta: doc.meta,
      len: doc.len,
      tf: doc.tf,
      messageCount: doc.messages ? doc.messages.length : 0,
    };
  }

  sessions() {
    const out = [];
    for (const d of this.docsMeta.values()) {
      if (d.kind === 'session') out.push(d);
    }
    return out;
  }

  subagentsOf(sessionId) {
    const out = [];
    for (const d of this.docsMeta.values()) {
      if (d.parentSessionId === sessionId) out.push(d);
    }
    out.sort((a, b) => (a.agentMeta?.spawnDepth || 1) - (b.agentMeta?.spawnDepth || 1));
    return out;
  }
}
