import { tokenize } from './util.mjs';

// BM25-lite over the in-memory postings, with subagent hits rolled up under
// their parent session. Snippets come from lazily-loaded doc text.
export function search(indexer, query, { limit = 20 } = {}) {
  const t0 = Date.now();
  const phrases = [...query.matchAll(/"([^"]+)"/g)].map((m) => m[1].toLowerCase());
  const terms = [...new Set(tokenize(query))];
  if (!terms.length) return { tookMs: 0, total: 0, results: [] };

  const N = indexer.docsMeta.size || 1;
  const scores = new Map(); // docId -> {score, matchedTerms:Set}
  for (const term of terms) {
    const posting = indexer.postings.get(term);
    if (!posting) continue;
    const df = posting.length;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    for (const [docId, tf] of posting) {
      const d = indexer.docsMeta.get(docId);
      if (!d) continue;
      const norm = tf / (tf + 1.2 * (0.25 + (0.75 * (d.len || 1)) / indexer.avgLen));
      let s = idf * norm;
      const title = (d.meta.title || '').toLowerCase();
      const fp = (d.meta.firstPrompt || '').toLowerCase();
      if (title.includes(term) || fp.includes(term)) s *= 3;
      let e = scores.get(docId);
      if (!e) scores.set(docId, (e = { score: 0, matched: new Set() }));
      e.score += s;
      e.matched.add(term);
    }
  }

  // Roll subagent docs up under their parent session.
  const bySession = new Map(); // sessionId -> {score, matched, bestDocId, matchedIn}
  for (const [docId, e] of scores) {
    const d = indexer.docsMeta.get(docId);
    const sid = d.sessionId;
    const cur = bySession.get(sid);
    if (!cur || e.score > cur.score) {
      bySession.set(sid, {
        score: e.score,
        matched: e.matched,
        bestDocId: docId,
        matchedIn: d.kind,
        allMatched: e.matched.size === terms.length,
      });
    }
  }

  let ranked = [...bySession.entries()].map(([sessionId, e]) => ({ sessionId, ...e }));
  // All-terms-present docs rank above partial matches.
  ranked.sort((a, b) => (b.allMatched - a.allMatched) || (b.score - a.score));

  // Phrase filter: require verbatim (case-insensitive) match in doc text.
  if (phrases.length) {
    ranked = ranked.filter((r) => {
      const doc = indexer.loadDoc(r.bestDocId);
      if (!doc) return false;
      const t = doc.text.toLowerCase();
      return phrases.every((p) => t.includes(p));
    });
  }

  const total = ranked.length;
  const top = ranked.slice(0, limit);
  const results = [];
  for (const r of top) {
    const sessionMeta = indexer.docsMeta.get(r.sessionId);
    if (!sessionMeta) continue;
    results.push({
      sessionId: r.sessionId,
      score: Math.round(r.score * 1000) / 1000,
      matchedIn: r.matchedIn,
      matchedDocId: r.bestDocId,
      snippets: makeSnippets(indexer, r.bestDocId, terms, phrases),
    });
  }
  return { tookMs: Date.now() - t0, total, results };
}

// Find up to 3 windows around term occurrences; return text + match ranges
// as offsets so the client renders <mark> itself (server emits no HTML).
function makeSnippets(indexer, docId, terms, phrases) {
  const doc = indexer.loadDoc(docId);
  if (!doc || !doc.text) return [];
  const text = doc.text;
  const lower = text.toLowerCase();
  const needles = [...phrases, ...terms].filter(Boolean);
  const snippets = [];
  const used = [];
  for (const needle of needles) {
    if (snippets.length >= 3) break;
    let idx = lower.indexOf(needle);
    while (idx !== -1 && used.some(([s, e]) => idx >= s - 50 && idx <= e + 50)) {
      idx = lower.indexOf(needle, idx + 1);
    }
    if (idx === -1) continue;
    let start = Math.max(0, idx - 120);
    let end = Math.min(text.length, idx + needle.length + 120);
    // expand to whitespace boundaries
    while (start > 0 && !/\s/.test(text[start])) start--;
    while (end < text.length && !/\s/.test(text[end])) end++;
    used.push([start, end]);
    const snippetText = text.slice(start, end).replace(/\s+/g, ' ').trim();
    const ranges = [];
    const snipLower = snippetText.toLowerCase();
    for (const n of needles) {
      let i = snipLower.indexOf(n);
      while (i !== -1 && ranges.length < 20) {
        ranges.push([i, i + n.length]);
        i = snipLower.indexOf(n, i + n.length);
      }
    }
    ranges.sort((a, b) => a[0] - b[0]);
    snippets.push({ docId, text: snippetText, ranges });
  }
  return snippets;
}
