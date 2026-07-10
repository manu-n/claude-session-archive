import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Prefer the native-install path; otherwise let the Terminal shell resolve
// `claude` from the user's own PATH (brew/npm installs).
const NATIVE = path.join(os.homedir(), '.local', 'bin', 'claude');
const CLAUDE_BIN = fs.existsSync(NATIVE) ? NATIVE : 'claude';

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const asq = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

// Opens a new Terminal.app window cd'd into the session's original cwd
// running `claude --resume <id>`. The cwd always comes from our own index —
// the request body only ever supplies the sessionId, which is regex-gated,
// so no user-controlled string reaches the shell.
export function resumeSession(indexer, { sessionId, fork = false, force = false }, cb) {
  if (!UUID_RE.test(sessionId || '')) {
    return cb({ status: 400, body: { error: 'invalid sessionId' } });
  }
  const doc = indexer.docsMeta.get(sessionId);
  if (!doc || doc.kind !== 'session') {
    return cb({ status: 404, body: { error: 'unknown session' } });
  }
  const liveInfo = indexer.live.get(sessionId);
  if (liveInfo && !force) {
    return cb({ status: 409, body: { error: 'live', pid: liveInfo.pid } });
  }
  let cwd = doc.meta.cwd || os.homedir();
  let usedFallbackCwd = false;
  if (!fs.existsSync(cwd)) {
    cwd = os.homedir();
    usedFallbackCwd = true;
  }
  const shellCmd = `cd ${shq(cwd)} && ${shq(CLAUDE_BIN)} --resume ${sessionId}${fork ? ' --fork-session' : ''}`;
  const script = `tell application "Terminal"\n  do script "${asq(shellCmd)}"\n  activate\nend tell`;
  execFile('osascript', ['-e', script], { timeout: 15_000 }, (err, _stdout, stderr) => {
    if (err) {
      const hint = /1743|not authorized/i.test(String(stderr) + String(err.message))
        ? 'Grant Automation permission: System Settings → Privacy & Security → Automation → allow node/Terminal to control Terminal. Or run the command manually.'
        : 'osascript failed — run the command manually.';
      return cb({ status: 500, body: { error: String(stderr || err.message).trim(), hint, command: shellCmd } });
    }
    cb({ status: 200, body: { ok: true, cwd, usedFallbackCwd, command: shellCmd } });
  });
}
