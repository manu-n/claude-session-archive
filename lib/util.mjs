import fs from 'node:fs';
import path from 'node:path';

// Shared tokenizer — must be identical for indexing and querying.
// No stemming/stopwords: identifiers like cleanupPeriodDays must survive.
const PURE_HEX = /^[0-9a-f]{16,}$/;
export function tokenize(text) {
  const out = [];
  for (const t of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    if (t.length < 2 || t.length > 40) continue;
    if (PURE_HEX.test(t)) continue; // uuid/hash spam guard
    out.push(t);
  }
  return out;
}

export function termFreq(tokens) {
  const tf = Object.create(null);
  for (const t of tokens) tf[t] = (tf[t] || 0) + 1;
  return tf;
}

export function atomicWriteJSON(file, obj) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

export function readJSON(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), ...args);
}
