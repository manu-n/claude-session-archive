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
// Tab mode presses Cmd-T through System Events (Terminal has no scripting
// verb for a new tab), which needs Accessibility permission. It types the
// command only after a new tab is confirmed to exist — never into a tab that
// was already there — and otherwise falls back to a new window.
function terminalScript(shellCmd, target) {
  const run = `do script "${asq(shellCmd)}"`;
  if (target === 'window') return `tell application "Terminal"\n  ${run}\n  activate\n  return "window"\nend tell`;
  return `tell application "Terminal"
  if (count of windows) is 0 then
    ${run}
    activate
    return "window"
  end if
  activate
  set n to count of windows
  set opened to false
  try
    tell application "System Events" to tell process "Terminal" to keystroke "t" using command down
    repeat 30 times
      delay 0.1
      if (count of windows) > n then
        set opened to true
        exit repeat
      end if
    end repeat
  end try
  if opened then
    delay 0.2
    ${run} in selected tab of front window
    return "tab"
  end if
  ${run}
  activate
  return "window-fallback"
end tell`;
}

export function resumeSession(indexer, { sessionId, fork = false, force = false, target = 'tab' }, cb) {
  if (target !== 'tab' && target !== 'window') {
    return cb({ status: 400, body: { error: 'invalid target' } });
  }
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
  const script = terminalScript(shellCmd, target);
  execFile('osascript', ['-e', script], { timeout: 15_000 }, (err, stdout, stderr) => {
    if (err) {
      const hint = /1743|not authorized/i.test(String(stderr) + String(err.message))
        ? 'Grant Automation permission: System Settings → Privacy & Security → Automation → allow node/Terminal to control Terminal. Or run the command manually.'
        : 'osascript failed — run the command manually.';
      return cb({ status: 500, body: { error: String(stderr || err.message).trim(), hint, command: shellCmd } });
    }
    const opened = String(stdout).trim();
    const fellBackToWindow = opened === 'window-fallback';
    cb({
      status: 200,
      body: {
        ok: true, cwd, usedFallbackCwd, command: shellCmd,
        openedIn: opened === 'tab' ? 'tab' : 'window',
        fellBackToWindow,
        hint: fellBackToWindow ? 'Could not open a tab, so a new window was used. Allow it under System Settings → Privacy & Security → Accessibility → Terminal.' : undefined,
      },
    });
  });
}
