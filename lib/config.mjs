import fs from 'node:fs';
import path from 'node:path';
import { CLAUDE_DIR } from './scan.mjs';
import { readJSON } from './util.mjs';

const DEFAULT_RETENTION_DAYS = 30;

// Layered effective-config for the panel. Read-only; each setting reports
// which file it came from so the user edits at the source.
export function getConfig(indexer) {
  const settingsPath = path.join(CLAUDE_DIR, 'settings.json');
  const localPath = path.join(CLAUDE_DIR, 'settings.local.json');
  const globalPath = path.join(path.dirname(CLAUDE_DIR), '.claude.json');
  const settings = readJSON(settingsPath, {});
  const local = readJSON(localPath, {});
  const global = readJSON(globalPath, {});

  const layered = (key, def) => {
    const layers = [
      { file: '~/.claude/settings.json', value: settings[key] ?? null },
      { file: '~/.claude/settings.local.json', value: local[key] ?? null },
    ];
    const winner = layers.filter((l) => l.value !== null).pop();
    return {
      key,
      effective: winner ? winner.value : def ?? null,
      source: winner ? winner.file : def !== undefined ? 'default' : 'not set',
      layers,
    };
  };

  const retention = layered('cleanupPeriodDays', DEFAULT_RETENTION_DAYS);
  retention.note = 'Session transcripts older than this are deleted by Claude Code cleanup. Set as top-level "cleanupPeriodDays" in ~/.claude/settings.json to change.';
  const retentionDays = retention.effective;

  let lastCleanup = null;
  try {
    lastCleanup = fs.readFileSync(path.join(CLAUDE_DIR, '.last-cleanup'), 'utf8').trim().replace(/^"|"$/g, '');
  } catch {}

  const now = Date.now();
  const expiry = indexer
    .sessions()
    .map((s) => {
      const expiresAt = new Date(new Date(s.meta.endedAt).getTime() + retentionDays * 86400_000);
      return {
        sessionId: s.sessionId,
        title: s.meta.title,
        expiresAt: expiresAt.toISOString(),
        daysLeft: Math.max(0, Math.round((expiresAt.getTime() - now) / 86400_000)),
      };
    })
    .sort((a, b) => a.daysLeft - b.daysLeft);

  const hooks = [];
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of g.hooks || []) hooks.push({ event, command: h.command || '' });
    }
  }

  return {
    settings: [
      retention,
      layered('model'),
      layered('theme'),
      layered('tui'),
      layered('enabledPlugins'),
    ],
    retentionDays,
    lastCleanup,
    expiry,
    hooks,
    permissionsAllowCount: (local.permissions?.allow || []).length,
    misc: {
      deepLinkTerminal: global.deepLinkTerminal ?? null,
      autoUpdates: global.autoUpdates ?? null,
      installMethod: global.installMethod ?? null,
      statusLine: settings.statusLine?.command || null,
      projectCount: Object.keys(global.projects || {}).length,
    },
  };
}

// Best-effort per-project last-session cost/duration from ~/.claude.json,
// joined into session summaries when lastSessionId matches.
export function getProjectStats() {
  const globalPath = path.join(path.dirname(CLAUDE_DIR), '.claude.json');
  const global = readJSON(globalPath, {});
  const bySessionId = new Map();
  for (const [projPath, p] of Object.entries(global.projects || {})) {
    if (p && p.lastSessionId) {
      bySessionId.set(p.lastSessionId, {
        projectPath: projPath,
        lastCost: p.lastCost ?? null,
        lastDuration: p.lastDuration ?? null,
      });
    }
  }
  return bySessionId;
}
