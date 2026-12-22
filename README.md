# Session Archive

A local web UI over your Claude Code session history (`~/.claude/projects`):
a searchable, categorised, resumable library of every session you've ever run.
Browse sessions on a categorised shelf, full-text search everything ever said
(subagent transcripts included), and resume any session in a new Terminal window.

Zero npm dependencies. One `node server.mjs` and you're browsing.

## Features

- **Fast indexing** — a 203 MB archive indexes in ~2.6 s cold and ~0.4 s on a
  warm start. Transcripts are parsed once and cached; restarts only re-read
  files that changed.
- **Full-text search** — user and assistant messages plus tool-call previews,
  across main sessions *and* subagent transcripts (subagent hits roll up under
  their parent session).
- **Automatic categorisation** — a background queue labels sessions with a
  local `claude -p` haiku call, 20 sessions per batch (~5 calls per 100
  sessions; a few thousand haiku tokens each, cost negligible). Labels are
  cached and only new or changed sessions are relabelled.
- **Transcript viewer that stays light** — big sessions are paginated on read:
  a 22.6 MB session loads as ~29 KB pages.
- **One-click resume** — opens a new Terminal.app tab (or a new window; the UI asks) in the session's
  original working directory running `claude --resume <id>`. "Resume as copy"
  forks the session instead. Live sessions are detected and refused unless
  forced.
- **Retention/config panel** — effective `cleanupPeriodDays` with its source
  file, last cleanup time, and which sessions will be erased soonest.

## Requirements

- Node 18+ (no npm install needed — zero dependencies)
- [Claude Code](https://claude.com/claude-code) with session history in
  `~/.claude/projects`
- macOS for the resume feature (it drives Terminal.app via AppleScript);
  browsing, search, and labelling work anywhere Node runs

## Quick start

```sh
git clone https://github.com/manu-n/claude-session-archive.git
cd claude-session-archive
node server.mjs           # http://127.0.0.1:7778
```

Options:

```sh
PORT=8080 node server.mjs     # pick a different port (default 7778)
node server.mjs --no-labels   # skip the LLM categorisation queue
node server.mjs --index-only  # build the cache and exit (timing/debug)
```

The server binds `127.0.0.1` only.

## Customising the taxonomy

Categories live in `lib/labels.mjs` as two arrays: `CATEGORIES` (the slugs)
and `CATEGORY_DEFS` (one-line definitions the labelling model sees). The
defaults are a generic developer taxonomy — debugging, incident-rca,
infra-ops, feature-dev, code-review, data-analysis, docs-writing,
tooling-config, experiments, personal, other. Edit both arrays to match your
own work (and optionally the matching colours in `CAT_COLORS` in
`public/app.js`), restart the server, then click **re-label all** in the UI
to reclassify everything.

## First-run notes

- The first resume may trigger a macOS Automation consent dialog ("node wants
  to control Terminal"). If it fails with error `-1743`, grant access under
  System Settings → Privacy & Security → Automation; as a fallback the UI
  copies the resume command to your clipboard so you can paste it into a
  terminal yourself.
- If you wrap the `claude` binary with your own shell wrapper, note that the
  labeller passes the prompt as an argv (not stdin) and parses the first JSON
  line of the output — wrappers that eat stdin or print extra lines around
  the JSON envelope are tolerated, but the first `{`-line must be the JSON
  envelope.

## Privacy

Everything runs and stays on your machine: the index, the cache, the UI.
Nothing is uploaded anywhere. The only thing that leaves the box is the
optional labelling step, and that goes through your own `claude` CLI (short
session summaries — title, first/last prompt, directory name, branch — sent
in batches to a haiku model under your own account). Run with `--no-labels`
if you don't want that.

## How it works

- **Index** — transcripts are streamed once and cached per-file in
  `cache/docs/`, keyed by mtime+size in `cache/manifest.json`. An in-memory
  BM25-lite inverted index is rebuilt from the cached term maps on every
  change. No database. Searchable text covers user/assistant messages plus
  tool-call previews; thinking blocks and bulk tool output are excluded.
- **Categories** — a background queue batches unlabelled sessions into
  `claude -p --model haiku` calls and caches results in `cache/labels.json`,
  keyed by session id plus a hash of the labelling input, so only new or
  changed sessions ever relabel. Failures park sessions as *uncategorised* —
  the UI keeps working.
- **Resume** — `POST /api/resume` validates the session against the index
  (the working directory never comes from the request), then AppleScript-opens
  a new Terminal.app tab or window (the UI asks on each Resume) running
  `cd <cwd> && claude --resume <id>`. A tab needs Accessibility permission for
  Terminal (Cmd-T goes through System Events); without it, resume falls back
  to a new window and says so. Live
  sessions (pid-verified from `~/.claude/sessions/`) are refused unless
  forced. "Resume as copy" passes `--fork-session`.

## License

MIT — see [LICENSE](LICENSE).
