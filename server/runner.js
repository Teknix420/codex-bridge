// Detached per-task runner: waits for a free slot, runs `codex exec`, records the outcome.
// Usage: node runner.js <taskId>
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const S = require('./store');

const id = process.argv[2];
const dir = S.taskDir(id);
const cancelFlag = path.join(dir, 'cancel.flag');

function log(msg) {
  fs.appendFileSync(path.join(dir, 'runner.log'), `[${S.now()}] ${msg}\n`);
}

function claimSlot() {
  // Returns true when this task moved from queued to running.
  return S.withLock(() => {
    const t = S.readTask(id);
    if (!t || t.status !== 'queued') return 'gone';
    if (S.runningCount() >= S.maxParallel()) return false;
    const g = require('./limits').guard(S.loadConfig());
    if (!g.allowed) {
      S.updateTask(id, { status: 'failed', error: g.message, finished_at: S.now() });
      return 'gone';
    }
    S.updateTask(id, { status: 'running', started_at: S.now() });
    return true;
  });
}

function git(cwd, args, extraEnv) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...(extraEnv || {}) },
  }).trim();
}

// Snapshot of the folder (tracked + untracked, respecting .gitignore) stored as a hidden ref,
// so codex_rollback can put the folder back. Only for git repos without worktree isolation.
function snapshot(t) {
  try {
    git(t.cwd, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { snapshot: null, snapshot_note: 'Folder is not a git repository; no rollback snapshot.' };
  }
  const top = git(t.cwd, ['rev-parse', '--show-toplevel']);
  const idx = path.join(dir, 'snapshot.index');
  const env = { GIT_INDEX_FILE: idx };
  try {
    let parent = [];
    try {
      parent = ['-p', git(top, ['rev-parse', 'HEAD'])];
      git(top, ['read-tree', 'HEAD'], env);
    } catch {}
    git(top, ['add', '-A'], env);
    const tree = git(top, ['write-tree'], env);
    const commit = git(top, ['commit-tree', tree, ...parent, '-m', `codex-bridge snapshot before ${id}`], {
      GIT_AUTHOR_NAME: 'codex-bridge', GIT_AUTHOR_EMAIL: 'codex-bridge@localhost',
      GIT_COMMITTER_NAME: 'codex-bridge', GIT_COMMITTER_EMAIL: 'codex-bridge@localhost',
    });
    git(top, ['update-ref', `refs/codex-bridge/${id}`, commit]);
    return { snapshot: commit, snapshot_repo: top };
  } catch (e) {
    return { snapshot: null, snapshot_note: `Snapshot failed: ${e.message.split('\n')[0]}` };
  } finally {
    try { fs.unlinkSync(idx); } catch {}
  }
}

function commitWorktree(t) {
  try {
    git(t.worktree, ['add', '-A']);
    if (!git(t.worktree, ['status', '--porcelain'])) return { commit: null };
    git(t.worktree, ['-c', 'user.name=Codex (via CodexBridge)', '-c', 'user.email=codex-bridge@localhost',
      'commit', '-q', '-m', `codex: ${t.title}\n\nCodexBridge task ${t.id}`]);
    return { commit: git(t.worktree, ['rev-parse', 'HEAD']) };
  } catch (e) {
    log(`worktree commit failed: ${e.message}`);
    return { commit: null, commit_error: e.message.split('\n')[0] };
  }
}

function collectImages(t) {
  const L = require('./limits');
  const src = path.join(L.CODEX_HOME, 'generated_images', t.session_id || '__none__');
  const started = Date.parse(t.started_at || t.created_at) - 5000;
  const found = fs.existsSync(src)
    ? fs.readdirSync(src)
        .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
        .map((f) => path.join(src, f))
        .filter((p) => fs.statSync(p).mtimeMs >= started)
        .sort((a, b) => fs.statSync(a).mtimeMs - fs.statSync(b).mtimeMs)
    : [];
  const img = t.image || {};
  fs.mkdirSync(img.out_dir, { recursive: true });
  const images = [];
  found.forEach((p, i) => {
    const ext = path.extname(p).toLowerCase();
    const words = img.name.split('-').filter(Boolean);
    const tokens = {
      name: img.name,
      Name: words.map((w) => w[0].toUpperCase() + w.slice(1)).join(''),
      name_snake: words.join('_'),
      nn: String(i + 1).padStart(2, '0'),
      id: t.id.slice(-6),
    };
    let base = (img.pattern || '{name}-{nn}-{id}').replace(/\{(\w+)\}/g, (m, k) => (k in tokens ? tokens[k] : m));
    if (fs.existsSync(path.join(img.out_dir, base + ext))) base += `-${tokens.id}`;
    const name = base + ext;
    const dest = path.join(img.out_dir, name);
    fs.copyFileSync(p, dest);
    const entry = { file: dest, source: p };
    if (img.target_size) {
      const r = postProcess(dest, img.target_size, img.fit || 'cover');
      Object.assign(entry, r);
    }
    images.push(entry);
  });
  // Index of every generated image with the prompt that made it.
  const index = path.join(img.out_dir, '_codex_images.jsonl');
  for (const e of images) {
    fs.appendFileSync(index, JSON.stringify({ at: S.now(), task: t.id, file: path.basename(e.file), style: img.style || null, prompt: img.prompt, references: t.attach_images || [] }) + '\n');
  }
  return { images, image_index: images.length ? index : null };
}

function postProcess(file, size, fit) {
  const cfg = S.loadConfig();
  const py = cfg.python || 'python';
  try {
    const out = execFileSync(py, [path.join(__dirname, 'imgtool.py'), file, size, fit], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
    return { resized: out.trim() };
  } catch (e) {
    return { resize_error: `Resize skipped (needs Python with Pillow): ${String(e.message).split('\n')[0]}` };
  }
}

function buildArgs(t) {
  const args = ['exec'];
  if (t.resume_session) args.push('resume', t.resume_session);
  // -i takes several values, so it must be followed by another flag, not the "-" prompt marker.
  for (const img of t.attach_images || []) args.push('-i', img);
  args.push('--json', '--skip-git-repo-check', '-o', path.join(dir, 'result.md'));
  if (!t.resume_session) {
    args.push('-C', t.cwd, '-s', t.sandbox);
  } else {
    // `exec resume` has no -C/-s flags: the runner sets cwd, and the sandbox goes via config
    // so it can't silently fall back to the user's config.toml default.
    args.push('-c', `sandbox_mode="${t.sandbox}"`);
  }
  if (t.model) args.push('-m', t.model);
  args.push('-c', `model_reasoning_effort=${t.effort}`);
  args.push('-c', 'approval_policy="never"');
  if (t.sandbox === 'workspace-write') {
    args.push('-c', `sandbox_workspace_write.network_access=${t.network ? 'true' : 'false'}`);
  }
  args.push('-'); // prompt from stdin
  return args;
}

async function main() {
  S.updateTask(id, { runner_pid: process.pid });
  log(`runner started pid=${process.pid}`);

  // Wait for a slot (queue).
  for (;;) {
    if (fs.existsSync(cancelFlag)) {
      S.updateTask(id, { status: 'cancelled', finished_at: S.now() });
      log('cancelled while queued');
      return;
    }
    const r = claimSlot();
    if (r === 'gone') return;
    if (r) break;
    await new Promise((res) => setTimeout(res, 3000));
  }

  const t = S.readTask(id);
  const codex = S.resolveCodex();
  const args = [...codex.pre, ...buildArgs(t)];
  log(`spawn ${codex.cmd} ${args.join(' ')}`);

  if (!t.worktree && t.sandbox !== 'read-only') S.updateTask(id, snapshot(t));

  const out = fs.openSync(path.join(dir, 'events.jsonl'), 'a');
  const err = fs.openSync(path.join(dir, 'stderr.log'), 'a');
  const child = spawn(codex.cmd, args, {
    cwd: t.cwd,
    stdio: ['pipe', 'pipe', err],
    windowsHide: true,
    shell: !!codex.shell,
  });
  S.updateTask(id, { codex_pid: child.pid });

  child.stdin.end(fs.readFileSync(path.join(dir, 'prompt.md')));

  let buf = '';
  child.stdout.on('data', (chunk) => {
    fs.writeSync(out, chunk);
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const ev = JSON.parse(line);
        if (ev.type === 'thread.started' && ev.thread_id) S.updateTask(id, { session_id: ev.thread_id });
        if (ev.type === 'turn.completed' && ev.usage) S.updateTask(id, { usage: ev.usage });
        if (ev.type === 'turn.failed' || ev.type === 'error') {
          S.updateTask(id, { error: (ev.error && ev.error.message) || ev.message || 'Codex reported an error' });
        }
      } catch {}
    }
  });

  const limitMin = Number(S.loadConfig().task_timeout_minutes || 60);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    log(`timeout after ${limitMin} min; killing Codex`);
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else child.kill('SIGTERM');
    } catch {}
  }, limitMin * 60000);

  const code = await new Promise((res) => {
    child.on('error', (e) => {
      log(`spawn error: ${e.message}`);
      S.updateTask(id, { error: `Could not start Codex: ${e.message}` });
      res(-1);
    });
    child.on('close', (c) => res(c));
  });
  clearTimeout(timer);
  if (timedOut) S.updateTask(id, { error: `Timed out after ${limitMin} minutes (task_timeout_minutes).` });

  const cancelled = fs.existsSync(cancelFlag);
  const hasResult = fs.existsSync(path.join(dir, 'result.md'));
  let status = cancelled ? 'cancelled' : code === 0 && hasResult ? 'succeeded' : 'failed';
  const patch = { status, exit_code: code, finished_at: S.now() };

  if (status === 'succeeded') {
    const fresh = S.readTask(id);
    // Worktree tasks: Codex's sandbox keeps .git read-only, so the bridge commits for it.
    if (fresh.worktree) Object.assign(patch, commitWorktree(fresh));
    // Image tasks: collect what Codex generated into the assets folder.
    if (fresh.kind === 'image') {
      const img = collectImages(fresh);
      Object.assign(patch, img);
      if (!img.images.length) {
        status = patch.status = 'failed';
        patch.error = 'Codex finished but no generated images were found.';
      }
    }
  }
  if (status === 'failed' && !S.readTask(id).error) patch.error = `Codex exited with code ${code}; see stderr.log`;
  const done = S.updateTask(id, patch);
  log(`finished status=${status} code=${code}`);
  const report = hasResult ? fs.readFileSync(path.join(dir, 'result.md'), 'utf8') : '';
  require('./memory').saveTaskOutcome(done, report);
  // Notification feed read by the plugin's prompt hook (and anything else that wants it).
  fs.appendFileSync(
    path.join(S.HOME, 'notifications.jsonl'),
    JSON.stringify({ at: S.now(), id, status, title: done.title, cwd: done.cwd, memory_project: done.memory_project, requested_by: done.requested_by || null }) + '\n'
  );
}

main().catch((e) => {
  try {
    log(`runner crash: ${e.stack || e}`);
    S.updateTask(id, { status: 'failed', error: `Runner crashed: ${e.message}`, finished_at: S.now() });
  } catch {}
  process.exit(1);
});
