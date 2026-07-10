import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readJSON } from './util.mjs';

export const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const LIVE_DIR = path.join(CLAUDE_DIR, 'sessions');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Walk ~/.claude/projects and enumerate every session + subagent transcript.
// Tolerates files vanishing mid-scan (30-day cleanup can race us).
export function scanSessions() {
  const docs = [];
  let projectDirs = [];
  try {
    projectDirs = fs.readdirSync(PROJECTS_DIR);
  } catch {
    return docs;
  }
  for (const slug of projectDirs) {
    const dir = path.join(PROJECTS_DIR, slug);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.jsonl')) continue;
      const sessionId = ent.name.slice(0, -6);
      if (!UUID_RE.test(sessionId)) continue;
      const filePath = path.join(dir, ent.name);
      let st;
      try {
        st = fs.statSync(filePath);
      } catch {
        continue;
      }
      if (st.size === 0) continue;
      docs.push({
        docId: sessionId,
        kind: 'session',
        sessionId,
        parentSessionId: null,
        filePath,
        projectSlug: slug,
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
      // Subagent transcripts live in a sibling dir <sessionId>/subagents/
      const subDir = path.join(dir, sessionId, 'subagents');
      let subEntries = [];
      try {
        subEntries = fs.readdirSync(subDir);
      } catch {
        continue;
      }
      for (const name of subEntries) {
        if (!name.endsWith('.jsonl')) continue;
        const agentId = name.slice(0, -6);
        const subPath = path.join(subDir, name);
        let sst;
        try {
          sst = fs.statSync(subPath);
        } catch {
          continue;
        }
        if (sst.size === 0) continue;
        const meta = readJSON(path.join(subDir, agentId + '.meta.json'), {});
        docs.push({
          docId: `${sessionId}/${agentId}`,
          kind: 'subagent',
          sessionId,
          parentSessionId: sessionId,
          filePath: subPath,
          projectSlug: slug,
          mtimeMs: sst.mtimeMs,
          size: sst.size,
          agentMeta: {
            agentType: meta.agentType || 'unknown',
            description: meta.description || '',
            spawnDepth: meta.spawnDepth || 1,
          },
        });
      }
    }
  }
  return docs;
}

// Live (currently running) sessions from ~/.claude/sessions/<pid>.json,
// pid-verified so stale registry files don't count.
export function readLiveSessions() {
  const live = new Map();
  let files = [];
  try {
    files = fs.readdirSync(LIVE_DIR);
  } catch {
    return live;
  }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const info = readJSON(path.join(LIVE_DIR, f));
    if (!info || !info.sessionId || !info.pid) continue;
    try {
      process.kill(info.pid, 0);
    } catch {
      continue; // process gone
    }
    live.set(info.sessionId, {
      sessionId: info.sessionId,
      pid: info.pid,
      cwd: info.cwd,
      name: info.name || null,
      status: info.status || null,
      startedAt: info.startedAt || null,
    });
  }
  return live;
}
