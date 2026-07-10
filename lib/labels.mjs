import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { atomicWriteJSON, readJSON, log } from './util.mjs';

// Resolve the claude binary: prefer ~/.local/bin/claude, fall back to PATH.
import fs from 'node:fs';
const NATIVE = path.join(os.homedir(), '.local', 'bin', 'claude');
const CLAUDE_BIN = fs.existsSync(NATIVE) ? NATIVE : 'claude';
const MODEL = 'claude-haiku-4-5-20251001';
const BATCH_SIZE = 20;

// Sessions are labelled into these categories by a local `claude -p` call.
// Edit BOTH arrays below to match your own work, then click "re-label all"
// in the UI to reclassify everything.
export const CATEGORIES = [
  'debugging',
  'incident-rca',
  'infra-ops',
  'feature-dev',
  'code-review',
  'data-analysis',
  'docs-writing',
  'tooling-config',
  'experiments',
  'personal',
  'other',
];

const CATEGORY_DEFS = `
- debugging: hunting down and fixing bugs, test failures, unexpected behaviour
- incident-rca: root-cause analysis of an incident, outage, degradation, data inconsistency
- infra-ops: Kubernetes/cloud/CI, deployments, databases, monitoring, infrastructure operations
- feature-dev: building or extending product features
- code-review: reviewing PRs/diffs, merge audits
- data-analysis: querying, exploring, reconciling or visualising data; metrics and reports
- docs-writing: writing documentation, READMEs, design docs, runbooks
- tooling-config: configuring dev tools, scripts, automation, workflow setup
- experiments: POCs, prototypes, playing with new tech
- personal: personal (non-work) topics
- other: anything else`;

// Background LLM labelling queue. Serial `claude -p` haiku calls, 20 sessions
// per call, results cached by sessionId + input hash so only new/changed
// sessions ever relabel.
export class Labeller {
  constructor(cacheDir) {
    this.labelsPath = path.join(cacheDir, 'labels.json');
    this.labels = readJSON(this.labelsPath, {});
    this.queue = [];
    this.queued = new Set();
    this.running = false;
    this.status = { queued: 0, running: false, done: 0, failed: 0, lastError: null, lastRunAt: null };
  }

  blurb(s) {
    return [
      `title: ${s.meta.title || '(none)'}`,
      `first prompt: ${(s.meta.firstPrompt || '').slice(0, 400)}`,
      `last prompt: ${(s.meta.lastPrompt || '').slice(0, 200)}`,
      `dir: ${path.basename(s.meta.cwd || '')} branch: ${s.meta.gitBranch || ''}`,
    ].join('\n');
  }

  inputHash(s) {
    return crypto.createHash('sha256').update(this.blurb(s)).digest('hex').slice(0, 16);
  }

  labelOf(sessionId) {
    return this.labels[sessionId] || null;
  }

  enqueue(sessions, { force = false } = {}) {
    let n = 0;
    for (const s of sessions) {
      if (this.queued.has(s.sessionId)) continue;
      const existing = this.labels[s.sessionId];
      if (!force && existing && existing.inputHash === this.inputHash(s)) continue;
      this.queue.push(s);
      this.queued.add(s.sessionId);
      n++;
    }
    this.status.queued = this.queue.length;
    if (n) this.pump();
    return n;
  }

  async pump() {
    if (this.running) return;
    this.running = true;
    this.status.running = true;
    while (this.queue.length) {
      const batch = this.queue.splice(0, BATCH_SIZE);
      this.status.queued = this.queue.length;
      try {
        await this.labelBatch(batch);
        this.status.done += batch.length;
      } catch (e) {
        this.status.lastError = e.message;
        log(`label batch failed: ${e.message} — retrying once in 60s`);
        await new Promise((r) => setTimeout(r, 60_000));
        try {
          await this.labelBatch(batch);
          this.status.done += batch.length;
        } catch (e2) {
          this.status.lastError = e2.message;
          this.status.failed += batch.length;
          log(`label batch failed again: ${e2.message} — parking ${batch.length} sessions as uncategorised`);
        }
      }
      for (const s of batch) this.queued.delete(s.sessionId);
      this.status.lastRunAt = new Date().toISOString();
    }
    this.running = false;
    this.status.running = false;
  }

  labelBatch(batch) {
    const refs = new Map(batch.map((s) => [s.sessionId.slice(0, 8), s]));
    const prompt = `You label Claude Code coding-session summaries with exactly one category each.

Categories (use these exact slugs):${CATEGORY_DEFS}

For each session below, respond with a JSON array only — no prose, no markdown fences:
[{"ref": "<ref>", "category": "<slug>", "tag": "<free-form tag, max 4 words>", "confidence": 0.0-1.0}]

Sessions:
${batch.map((s) => `--- ref: ${s.sessionId.slice(0, 8)}\n${this.blurb(s)}`).join('\n')}`;

    return new Promise((resolve, reject) => {
      const env = { ...process.env, PATH: `${path.dirname(CLAUDE_BIN)}:${process.env.PATH}` };
      for (const k of Object.keys(env)) {
        if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_')) delete env[k];
      }
      // Prompt goes as an argv, not stdin: some shell wrappers around the
      // claude binary consume piped stdin, which would hang the call.
      const child = execFile(
        CLAUDE_BIN,
        ['-p', prompt, '--model', MODEL, '--output-format', 'json', '--no-session-persistence'],
        { env, timeout: 180_000, maxBuffer: 10 * 1024 * 1024 },
        (err, stdout) => {
          if (err) return reject(new Error(`claude -p: ${err.message.slice(0, 200)}`));
          try {
            // Wrappers around the claude binary may add their own lines
            // around the JSON envelope — parse the first line that is a
            // JSON object.
            let envelope = null;
            for (const line of stdout.split('\n')) {
              if (!line.trim().startsWith('{')) continue;
              try { envelope = JSON.parse(line); break; } catch {}
            }
            if (!envelope) throw new Error('no JSON envelope in output');
            let text = typeof envelope === 'string' ? envelope : envelope.result || '';
            text = text.replace(/^```(json)?\s*/m, '').replace(/```\s*$/m, '').trim();
            const arr = JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1));
            let matched = 0;
            for (const item of arr) {
              const s = refs.get(String(item.ref || '').slice(0, 8));
              if (!s) continue;
              matched++;
              const category = CATEGORIES.includes(item.category) ? item.category : 'other';
              this.labels[s.sessionId] = {
                category,
                tag: String(item.tag || '').slice(0, 60),
                confidence: typeof item.confidence === 'number' ? item.confidence : null,
                labelledAt: new Date().toISOString(),
                model: MODEL,
                inputHash: this.inputHash(s),
              };
            }
            if (!matched) return reject(new Error('no refs matched in model output'));
            atomicWriteJSON(this.labelsPath, this.labels);
            log(`labelled ${matched}/${refs.size} sessions`);
            resolve();
          } catch (e) {
            reject(new Error(`parse model output: ${e.message.slice(0, 200)}`));
          }
        }
      );
      child.stdin.end();
    });
  }
}
