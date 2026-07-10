import fs from 'node:fs';
import readline from 'node:readline';
import { tokenize, termFreq } from './util.mjs';

const TEXT_CAP = 2000; // chars of a text block kept for transcript view
const PREVIEW_CAP = 500; // chars of tool input / result kept for search + view

function clip(s, n) {
  if (typeof s !== 'string') return '';
  return s.length > n ? s.slice(0, n) : s;
}

function stringify(v, n) {
  if (typeof v === 'string') return clip(v, n);
  try {
    return clip(JSON.stringify(v), n);
  } catch {
    return '';
  }
}

// Stream one transcript JSONL into a SessionDoc: metadata, truncated
// message representations for the transcript view, searchable plain text,
// and a term-frequency map. Byte offsets are tracked per line so a full
// message can later be seek-read from the raw file.
export async function extractDoc(scanEntry) {
  const { filePath, docId, kind, sessionId, parentSessionId, projectSlug } = scanEntry;
  const meta = {
    title: null,
    firstPrompt: null,
    lastPrompt: null,
    cwd: null,
    gitBranch: null,
    version: null,
    startedAt: null,
    endedAt: new Date(scanEntry.mtimeMs).toISOString(),
    counts: { user: 0, assistant: 0, toolUses: 0 },
    models: [],
    usage: { in: 0, out: 0, cacheWrite: 0, cacheRead: 0 },
  };
  const messages = [];
  const textParts = [];
  const models = new Set();

  const stream = fs.createReadStream(filePath);
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let offset = 0;

  for await (const line of rl) {
    const lineOffset = offset;
    offset += Buffer.byteLength(line, 'utf8') + 1;
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const type = obj.type;

    if (type === 'ai-title') {
      if (obj.aiTitle) meta.title = obj.aiTitle; // last one wins
      continue;
    }
    if (type === 'last-prompt') {
      if (obj.lastPrompt) meta.lastPrompt = clip(obj.lastPrompt, PREVIEW_CAP);
      continue;
    }
    if (type !== 'user' && type !== 'assistant') continue;

    if (obj.timestamp && !meta.startedAt) meta.startedAt = obj.timestamp;
    if (obj.cwd && !meta.cwd) meta.cwd = obj.cwd;
    if (obj.gitBranch && !meta.gitBranch) meta.gitBranch = obj.gitBranch;
    if (obj.version && !meta.version) meta.version = obj.version;

    const msg = obj.message || {};
    const role = msg.role || type;
    meta.counts[type] = (meta.counts[type] || 0) + 1;

    if (type === 'assistant') {
      if (msg.model) models.add(msg.model);
      const u = msg.usage;
      if (u) {
        meta.usage.in += u.input_tokens || 0;
        meta.usage.out += u.output_tokens || 0;
        meta.usage.cacheWrite += u.cache_creation_input_tokens || 0;
        meta.usage.cacheRead += u.cache_read_input_tokens || 0;
      }
    }

    const blocks = [];
    const content = msg.content;
    if (typeof content === 'string') {
      blocks.push({ t: 'text', text: clip(content, TEXT_CAP), truncated: content.length > TEXT_CAP });
      if (!obj.isMeta && !content.startsWith('<')) textParts.push(content);
      if (type === 'user' && !obj.isMeta && !content.startsWith('<') && !meta.firstPrompt) {
        meta.firstPrompt = clip(content, PREVIEW_CAP);
      }
    } else if (Array.isArray(content)) {
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text') {
          blocks.push({ t: 'text', text: clip(b.text, TEXT_CAP), truncated: (b.text || '').length > TEXT_CAP });
          if (b.text) textParts.push(b.text);
          if (type === 'user' && !obj.isMeta && b.text && !b.text.startsWith('<') && !meta.firstPrompt) {
            meta.firstPrompt = clip(b.text, PREVIEW_CAP);
          }
        } else if (b.type === 'thinking') {
          blocks.push({ t: 'thinking', chars: (b.thinking || '').length });
        } else if (b.type === 'tool_use') {
          meta.counts.toolUses++;
          const inputPreview = stringify(b.input, 200);
          blocks.push({ t: 'tool_use', name: b.name || '?', inputPreview });
          textParts.push(`${b.name || ''} ${stringify(b.input, PREVIEW_CAP)}`);
        } else if (b.type === 'tool_result') {
          const raw = stringify(b.content, PREVIEW_CAP);
          const full = typeof b.content === 'string' ? b.content.length : raw.length;
          blocks.push({ t: 'tool_result', chars: full, preview: clip(raw, 300) });
          textParts.push(raw);
        } else if (b.type === 'image') {
          blocks.push({ t: 'image' });
        }
      }
    }
    if (blocks.length) {
      messages.push({
        i: messages.length,
        role,
        ts: obj.timestamp || null,
        uuid: obj.uuid || null,
        lineOffset,
        lineLength: Buffer.byteLength(line, 'utf8'),
        isMeta: !!obj.isMeta,
        isSidechain: !!obj.isSidechain,
        blocks,
      });
    }
  }

  meta.models = [...models];
  if (meta.title) textParts.unshift(meta.title);
  const text = textParts.join('\n');
  const tokens = tokenize(text);
  return {
    docId,
    kind,
    sessionId,
    parentSessionId,
    projectSlug,
    agentMeta: scanEntry.agentMeta || null,
    meta,
    messages,
    text,
    tf: termFreq(tokens),
    len: tokens.length,
  };
}

// Seek-read one raw JSONL line and return its untruncated content blocks.
export function readFullMessage(filePath, lineOffset, lineLength, cap = 2 * 1024 * 1024) {
  const clipped = lineLength > cap;
  const len = Math.min(lineLength, cap);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, len, lineOffset);
  } finally {
    fs.closeSync(fd);
  }
  let obj;
  try {
    obj = JSON.parse(buf.toString('utf8'));
  } catch {
    if (clipped) return { clipped: true, blocks: [{ t: 'text', text: buf.toString('utf8').slice(0, 100000) }] };
    return { clipped: false, blocks: [] };
  }
  const content = obj.message?.content;
  const blocks = [];
  if (typeof content === 'string') {
    blocks.push({ t: 'text', text: content });
  } else if (Array.isArray(content)) {
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') blocks.push({ t: 'text', text: b.text || '' });
      else if (b.type === 'thinking') blocks.push({ t: 'thinking', text: b.thinking || '' });
      else if (b.type === 'tool_use') blocks.push({ t: 'tool_use', name: b.name || '?', input: JSON.stringify(b.input, null, 2) });
      else if (b.type === 'tool_result') blocks.push({ t: 'tool_result', text: typeof b.content === 'string' ? b.content : JSON.stringify(b.content, null, 2) });
      else if (b.type === 'image') blocks.push({ t: 'image' });
    }
  }
  return { clipped, blocks };
}
