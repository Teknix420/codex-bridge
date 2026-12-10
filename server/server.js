#!/usr/bin/env node
// CodexBridge MCP server (stdio, no dependencies).
// Lets Claude sessions hand coding tasks to the local Codex CLI and collect the results.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const S = require('./store');
const M = require('./memory');
const TEMPLATES = require('./templates');
const L = require('./limits');

const VERSION = '0.1.0';
const RUNNER = path.join(__dirname, 'runner.js');
const MAX_WAIT = 540;

// ---------- helpers ----------

function preamble(t, { template, memoryText }) {
  const lines = [
    'You are Codex, taking a task handed to you by Claude (Anthropic) through CodexBridge.',
    `Work only inside this folder: ${t.cwd}`,
  ];
  if (t.branch) {
    lines.push(`This folder is a git worktree on branch ${t.branch}, made for this task. Do not run git commit or push: CodexBridge commits your changes to that branch when you finish.`);
  } else lines.push('Do not commit or push unless the task explicitly says so.');
  if (t.protected_paths && t.protected_paths.length) {
    lines.push(`Never modify these protected paths (relative to the project root): ${t.protected_paths.join(', ')}`);
  }
  if (t.dry_run) {
    lines.push('DRY RUN: do not change any files. Investigate, then describe exactly what you would change (files, edits, commands) and why.');
  }
  lines.push(
    'Do not publish anything, delete data outside the task, or install software globally unless the task explicitly says so.',
    'Claude will review and test everything you change, so keep changes focused on the task.',
    '',
    'When you finish, end with a short report:',
    '1. What you changed (files and why).',
    '2. How you tested it, and how Claude can test it.',
    '3. Anything unfinished, risky, or that needs a decision.',
    'If you learned a lasting fact about this project that future tasks should know (a convention, a gotcha, a command),',
    'add it as a line starting with "MEMORY: ". It will be saved to the shared project memory.',
    ''
  );
  if (memoryText) lines.push(memoryText);
  if (template) lines.push(`--- TEMPLATE: ${template} ---`, TEMPLATES[template].text, '');
  lines.push('--- TASK ---', '');
  return lines.join('\n');
}

function makeWorktree(task, cwd) {
  let top;
  try {
    top = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch {
    throw new Error('isolation "worktree" needs cwd to be inside a git repository.');
  }
  try {
    execFileSync('git', ['-C', top, 'rev-parse', '--verify', 'HEAD'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    throw new Error('isolation "worktree" needs at least one commit in the repository.');
  }
  const rel = path.relative(top, cwd);
  const branch = `codex/${task.id}`;
  const wt = path.join(S.HOME, 'worktrees', `${path.basename(top)}-${task.id}`);
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  execFileSync('git', ['-C', top, 'worktree', 'add', '-b', branch, wt, 'HEAD'], { windowsHide: true, stdio: 'ignore' });
  const base = execFileSync('git', ['-C', top, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
  return { worktree: wt, branch, base_commit: base, repo: top, cwd: path.join(wt, rel) };
}

function launch(task, promptText) {
  S.ensureDirs();
  const dir = S.taskDir(task.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prompt.md'), promptText);
  S.writeTask(task);
  const child = spawn(process.execPath, [RUNNER, task.id], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  S.updateTask(task.id, { runner_pid: child.pid });
}

function mustTask(id) {
  const t = S.reconcile(S.readTask(id));
  if (!t) throw new Error(`No task with id ${id}. Use codex_status to list tasks.`);
  return t;
}

function brief(t) {
  const dur = t.started_at
    ? Math.round(((t.finished_at ? Date.parse(t.finished_at) : Date.now()) - Date.parse(t.started_at)) / 1000)
    : null;
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    cwd: t.cwd,
    effort: t.effort,
    model: t.model || '(Codex default)',
    sandbox: t.sandbox,
    requested_by: t.requested_by || null,
    parent_task: t.parent_task || null,
    template: t.template || null,
    review: t.review || null,
    branch: t.branch || null,
    worktree: t.worktree || null,
    created_at: t.created_at,
    started_at: t.started_at || null,
    finished_at: t.finished_at || null,
    seconds: dur,
    error: t.error || null,
  };
}

async function waitFor(id, seconds) {
  const end = Date.now() + Math.min(Math.max(0, seconds || 0), MAX_WAIT) * 1000;
  let t = mustTask(id);
  while (!S.FINAL.includes(t.status) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 2000));
    t = mustTask(id);
  }
  return t;
}

function readEvents(id) {
  const file = path.join(S.taskDir(id), 'events.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function activity(id) {
  const commands = [];
  const files = new Set();
  for (const ev of readEvents(id)) {
    if (ev.type !== 'item.completed' || !ev.item) continue;
    const it = ev.item;
    if (it.type === 'command_execution') {
      commands.push(`${it.exit_code === 0 ? 'ok ' : `exit ${it.exit_code} `}${String(it.command || '').slice(0, 200)}`);
    } else if (it.type === 'file_change' && Array.isArray(it.changes)) {
      for (const c of it.changes) files.add(`${c.kind || 'change'} ${c.path}`);
    }
  }
  return { commands, files: [...files] };
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function gitStatus(t) {
  if (!fs.existsSync(t.cwd)) return '(folder no longer exists)';
  try {
    const out = { status: git(t.cwd, ['status', '--short']) || '(clean)' };
    if (t.base_commit) {
      out.commits_since_base = git(t.cwd, ['log', '--oneline', `${t.base_commit}..HEAD`]) || '(none)';
      out.diff_stat_vs_base = git(t.cwd, ['diff', '--stat', t.base_commit]) || '(no changes)';
    }
    return out;
  } catch {
    return '(not a git repository)';
  }
}

function readIf(file, max = 60000) {
  if (!fs.existsSync(file)) return null;
  const s = fs.readFileSync(file, 'utf8');
  return s.length > max ? `${s.slice(0, max)}\n...[truncated]` : s;
}

function tail(file, lines) {
  const s = readIf(file, 2_000_000);
  return s ? s.trimEnd().split('\n').slice(-lines).join('\n') : null;
}

function killTree(pid) {
  if (!pid || !S.isAlive(pid)) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGTERM');
  } catch {}
}

// ---------- tools ----------

const effortDesc =
  'Reasoning effort: "low" for trivial edits, "medium" (default) for normal work, "high" for hard bugs or design-heavy work, "xhigh" only when truly needed.';

const TOOLS = [
  {
    name: 'codex_assign',
    description:
      'Hand a coding task to Codex (OpenAI coding agent) running on this PC. Runs in the background; returns a task id at once (or waits up to wait_seconds). Give Codex a self-contained brief: goal, files, constraints, and how to verify. You must review and test what Codex changes before reporting it as done.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The full task brief for Codex.' },
        cwd: { type: 'string', description: 'Absolute path of the folder Codex should work in.' },
        title: { type: 'string', description: 'Short label for the task list.' },
        effort: { type: 'string', enum: S.EFFORTS, description: effortDesc },
        model: { type: 'string', description: 'Optional model override; omit to use Codex\'s configured default.' },
        sandbox: {
          type: 'string',
          enum: S.SANDBOXES,
          description: '"workspace-write" (default): may edit files in cwd. "read-only": investigate/review only. "danger-full-access": no sandbox; only when the user asked for it.',
        },
        template: {
          type: 'string',
          enum: Object.keys(TEMPLATES),
          description: 'Optional task template (see codex_templates); sets standard instructions and default effort/sandbox.',
        },
        isolation: {
          type: 'string',
          enum: ['none', 'worktree'],
          description:
            '"none" (default): Codex edits cwd directly. "worktree": Codex works in a new git worktree on branch codex/<task id>, leaving your checkout untouched; merge the branch after review. Needs a git repo with a commit.',
        },
        include_memory: { type: 'boolean', description: 'Inject shared global + project memory into the brief (default true).' },
        dry_run: { type: 'boolean', description: 'Read-only: Codex plans the change and reports what it would do, changing nothing.' },
        requested_by: { type: 'string', description: 'Who is assigning (e.g. thread or project name), for the task list.' },
        wait_seconds: { type: 'number', description: `Optionally block up to this many seconds (max ${MAX_WAIT}) for the task to finish.` },
      },
      required: ['prompt', 'cwd'],
    },
  },
  {
    name: 'codex_image',
    description:
      'Have Codex generate images with its built-in image model. CodexBridge saves them into the project (asset preset folder or out_dir), names them, optionally resizes them, and logs each prompt in _codex_images.jsonl next to them. Look at every image before using it.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What to draw: subject, composition, mood, colours, what to leave out (e.g. "no text").' },
        cwd: { type: 'string', description: 'Absolute path of the project folder (must be approved).' },
        count: { type: 'number', description: 'How many images, 1-8 (default 1).' },
        name: { type: 'string', description: 'Base name for the files, e.g. "forest-bg".' },
        style: { type: 'string', description: 'Style preset: cinematic-dark, game-concept, ui-icon, pixel-art, texture-tileable, or one from config image_styles.' },
        asset_preset: { type: 'string', description: 'Output folder/naming preset: default, unreal, unity, godot, web, or one from config.' },
        out_dir: { type: 'string', description: 'Override the output folder (relative to the project root, or absolute).' },
        target_size: { type: 'string', description: 'Resize after generation, e.g. "3000x3000" (needs Python + Pillow).' },
        fit: { type: 'string', enum: ['cover', 'contain', 'stretch'], description: 'How to resize (default cover = crop to fill).' },
        reference_images: { type: 'array', items: { type: 'string' }, description: 'Image paths Codex should use as reference.' },
        variation_of: { type: 'string', description: 'Path of an existing image to make variations of.' },
        effort: { type: 'string', enum: S.EFFORTS },
        title: { type: 'string' },
        requested_by: { type: 'string' },
        wait_seconds: { type: 'number' },
      },
      required: ['prompt', 'cwd'],
    },
  },
  {
    name: 'codex_rollback',
    description:
      'Undo a finished Codex task by restoring the folder to the snapshot taken just before it ran (files it added are removed). Refuses if later Codex tasks changed the same repo, unless force is true.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' }, force: { type: 'boolean' } }, required: ['task_id'] },
  },
  {
    name: 'codex_limits',
    description:
      'Codex\'s remaining usage allowance (percent left, reset time) and whether new tasks may start. New tasks are refused under the configured floor (default 5%). Check this before planning a lot of Codex work.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'codex_selftest',
    description: 'Check the setup: Codex CLI, config, approved folders, usage data, git, Python/Pillow, state folder.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'codex_review',
    description:
      'Record your review of a finished Codex task after you have read the diff and run the tests. "approved" requires saying how you tested it. Use codex_followup to send fixes back to Codex for "changes_requested".',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        verdict: { type: 'string', enum: ['approved', 'changes_requested', 'rejected'] },
        tested: { type: 'string', description: 'What you ran or checked.' },
        notes: { type: 'string' },
      },
      required: ['task_id', 'verdict'],
    },
  },
  {
    name: 'codex_templates',
    description: 'List the task templates codex_assign accepts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'codex_usage',
    description: 'Token usage of Codex tasks, totalled and per task, optionally since a date.',
    inputSchema: {
      type: 'object',
      properties: { since: { type: 'string', description: 'ISO date, e.g. 2026-12-01.' }, per_task: { type: 'boolean' } },
    },
  },
  {
    name: 'codex_cleanup',
    description:
      'Remove the git worktree of a finished worktree-isolated task. Keeps its branch unless delete_branch is true. Refuses if the worktree has uncommitted changes, unless force is true.',
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, delete_branch: { type: 'boolean' }, force: { type: 'boolean' } },
      required: ['task_id'],
    },
  },
  {
    name: 'memory_read',
    description:
      'Read shared memory notes that Claude and Codex both use. scope "global" = all projects; "project" = notes for the repo/folder given in project. Omit key to read all notes in the scope.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'project', 'all'] },
        project: { type: 'string', description: 'Absolute folder path (any folder inside the repo works).' },
        key: { type: 'string' },
      },
      required: ['scope'],
    },
  },
  {
    name: 'memory_write',
    description:
      'Save a shared memory note (Markdown). Use for lasting facts: conventions, commands, decisions, gotchas. mode "append" adds a dated bullet; "replace" overwrites the note. Notes are injected into future Codex tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'project'] },
        project: { type: 'string' },
        key: { type: 'string', description: 'Note name, e.g. "conventions", "build-commands".' },
        content: { type: 'string' },
        mode: { type: 'string', enum: ['replace', 'append'] },
        author: { type: 'string', description: 'Who wrote it (default "claude").' },
      },
      required: ['scope', 'key', 'content'],
    },
  },
  {
    name: 'memory_delete',
    description: 'Delete one shared memory note.',
    inputSchema: {
      type: 'object',
      properties: { scope: { type: 'string', enum: ['global', 'project'] }, project: { type: 'string' }, key: { type: 'string' } },
      required: ['scope', 'key'],
    },
  },
  {
    name: 'codex_followup',
    description:
      'Send a follow-up instruction to a finished Codex task, continuing the same Codex conversation (e.g. "fix the failing test you introduced"). Creates a new task id linked to the original.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        prompt: { type: 'string' },
        effort: { type: 'string', enum: S.EFFORTS, description: effortDesc },
        wait_seconds: { type: 'number' },
      },
      required: ['task_id', 'prompt'],
    },
  },
  {
    name: 'codex_status',
    description: 'Show one Codex task\'s status, or list recent tasks (newest first) when task_id is omitted.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        limit: { type: 'number', description: 'How many tasks to list (default 10).' },
        active_only: { type: 'boolean', description: 'List only queued/running tasks.' },
      },
    },
  },
  {
    name: 'codex_wait',
    description: `Wait up to timeout_seconds (default 300, max ${MAX_WAIT}) for a Codex task to finish, then return its status. Call again if it is still running.`,
    inputSchema: {
      type: 'object',
      properties: { task_id: { type: 'string' }, timeout_seconds: { type: 'number' } },
      required: ['task_id'],
    },
  },
  {
    name: 'codex_result',
    description:
      'Get a Codex task\'s final report, the commands it ran, files it changed, and the folder\'s git status, for review. Works on running tasks too (partial).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string' },
        include_log: { type: 'boolean', description: 'Also include the tail of Codex\'s stderr log.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'codex_cancel',
    description: 'Cancel a queued or running Codex task (kills the Codex process tree).',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] },
  },
];

function checkCwd(cwd) {
  if (!cwd || !path.isAbsolute(cwd)) throw new Error('cwd must be an absolute path.');
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`Folder does not exist: ${cwd}`);
  return path.resolve(cwd);
}

function tplEffort(name, cfg) {
  if (!name) return null;
  const o = cfg.templates && cfg.templates[name];
  return (o && o.effort) || (TEMPLATES[name] && TEMPLATES[name].effort) || null;
}

function checkEffort(e) {
  if (e === undefined || e === null || e === '') return 'medium';
  const v = String(e).toLowerCase().replace(/[\s_-]/g, '');
  const map = { low: 'low', medium: 'medium', med: 'medium', high: 'high', xhigh: 'xhigh', extrahigh: 'xhigh' };
  if (!map[v]) throw new Error(`effort must be one of ${S.EFFORTS.join(', ')}`);
  return map[v];
}

const IMAGE_STYLES = {
  'cinematic-dark':
    'Dark cinematic photoreal art: near-black navy/violet palette with one saturated accent light, a single strong subject, fine film grain, no text.',
  'game-concept': 'Painterly video-game concept art, clear silhouette, readable shapes, dramatic lighting, no text or UI.',
  'ui-icon': 'Clean flat UI icon, centred subject, simple shapes, plain transparent-looking background, no text.',
  'pixel-art': 'Crisp pixel art with a limited palette, no anti-aliasing blur, no text.',
  'texture-tileable': 'Seamless tileable texture, even lighting, no visible seams, no perspective, no text.',
};

// Where generated images go and how they are named, per kind of project. Paths are relative to
// the project root. Naming tokens: {name} kebab-case, {Name} PascalCase, {name_snake}, {nn} 01.., {id} task id tail.
// Add your own under "asset_presets" in config.json, and pick one per folder with "asset_preset".
const ASSET_PRESETS = {
  default: { images_dir: 'assets/codex-images', naming: '{name}-{nn}-{id}' },
  unreal: { images_dir: 'Content/Generated/Textures', naming: 'T_{Name}_{nn}' },
  unity: { images_dir: 'Assets/Art/Generated', naming: '{Name}_{nn}' },
  godot: { images_dir: 'assets/generated', naming: '{name_snake}_{nn}' },
  web: { images_dir: 'public/images/generated', naming: '{name}-{nn}' },
};

// Refuses when Codex usage is under the floor; otherwise returns any warning to pass on.
function usageGate(cfg) {
  const g = L.guard(cfg);
  if (!g.allowed) throw new Error(g.message);
  return [g.warning, g.stale].filter(Boolean).join(' ') || null;
}

// Checks shared by every task-starting tool: folder approved, sandbox allowed, usage above floor.
function prepare(a, cwdIn, sandbox) {
  const cwd = checkCwd(cwdIn);
  if (!S.SANDBOXES.includes(sandbox)) throw new Error(`sandbox must be one of ${S.SANDBOXES.join(', ')}`);
  const cfg = S.loadConfig();
  const rule = S.folderRule(cwd);
  if (!rule) {
    throw new Error(
      `Folder not approved for Codex: ${cwd}\nApproved folders: ${cfg.allowed_folders.map((f) => f.path).join(', ') || '(none)'}\n` +
        `Ask the user to add it to "allowed_folders" in ${S.CONFIG_FILE} (Claude cannot do this through the tools).`
    );
  }
  if (sandbox === 'danger-full-access' && !rule.allow_full_access) {
    throw new Error(`sandbox "danger-full-access" is not allowed for ${rule.path} (set allow_full_access in ${S.CONFIG_FILE}).`);
  }
  const gate = usageGate(cfg);
  return { cwd, cfg, rule, sandbox, gate };
}

function baseTask(a, p, extra) {
  return {
    id: S.newId(),
    title: a.title || String(a.prompt).trim().split('\n')[0].slice(0, 80),
    status: 'queued',
    cwd: p.cwd,
    model: a.model || p.cfg.default_model || null,
    sandbox: p.sandbox,
    requested_by: a.requested_by || null,
    memory_project: M.projectRoot(p.cwd),
    network: !!p.rule.network,
    protected_paths: [...(p.cfg.protected_paths || []), ...(p.rule.protected_paths || [])],
    created_at: S.now(),
    ...extra,
  };
}

function memoryFor(a, p) {
  const inject = a.include_memory !== undefined ? a.include_memory : !(p.cfg.memory && p.cfg.memory.inject === false);
  return inject ? M.promptBlock(p.cwd, p.cfg.memory && p.cfg.memory.max_chars) : '';
}

async function finishCall(id, waitSeconds, warning) {
  const t = waitSeconds ? await waitFor(id, waitSeconds) : mustTask(id);
  const out = { task: brief(t), note: hint(t) };
  // A finished task has refreshed the usage snapshot, so re-check instead of passing on a stale note.
  if (warning && !['queued', 'running'].includes(t.status)) {
    const g = L.guard(S.loadConfig());
    warning = g.warning || null;
  }
  if (warning) out.usage_warning = warning;
  return out;
}

// Glob (*, **, ?) to RegExp, matched against forward-slash paths relative to the project root.
function globRe(g) {
  const s = String(g).replace(/\\/g, '/').replace(/^\.\//, '');
  let re = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '*' && s[i + 1] === '*') {
      re += '.*';
      i++;
      if (s[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}(/.*)?$`, 'i');
}

function changedFiles(t) {
  try {
    const root = git(t.cwd, ['rev-parse', '--show-toplevel']);
    const base = t.base_commit || t.snapshot;
    const out = base ? git(root, ['diff', '--name-only', base]) : '';
    const untracked = git(root, ['ls-files', '--others', '--exclude-standard']);
    return [...new Set([...out.split('\n'), ...untracked.split('\n')].filter(Boolean))];
  } catch {
    return null;
  }
}

function protectedViolations(t) {
  if (!t.protected_paths || !t.protected_paths.length) return [];
  const files = changedFiles(t) || [];
  const res = t.protected_paths.map(globRe);
  return files.filter((f) => res.some((r) => r.test(f)));
}

const handlers = {
  async codex_assign(a) {
    if (!a.prompt || !String(a.prompt).trim()) throw new Error('prompt is required.');
    const tpl = a.template ? TEMPLATES[a.template] : null;
    if (a.template && !tpl) throw new Error(`Unknown template ${a.template}. Use codex_templates.`);
    const p = prepare(a, a.cwd, a.dry_run ? 'read-only' : a.sandbox || (tpl && tpl.sandbox) || 'workspace-write');
    const task = baseTask(a, p, {
      effort: checkEffort(a.effort || tplEffort(a.template, p.cfg) || p.cfg.default_effort),
      template: a.template || null,
      dry_run: !!a.dry_run,
    });
    const isolation = a.isolation || 'none';
    if (!['none', 'worktree'].includes(isolation)) throw new Error('isolation must be "none" or "worktree".');
    if (isolation === 'worktree' && !a.dry_run) Object.assign(task, makeWorktree(task, p.cwd));
    if (p.cfg.review_required !== false && !a.dry_run) task.review = 'pending';
    launch(task, preamble(task, { template: a.template, memoryText: memoryFor(a, p) }) + a.prompt);
    return finishCall(task.id, a.wait_seconds, p.gate);
  },

  async codex_image(a) {
    if (!a.prompt || !String(a.prompt).trim()) throw new Error('prompt is required.');
    if (!a.cwd) throw new Error('cwd (the project folder) is required.');
    const p = prepare(a, a.cwd, 'read-only');
    const presets = { ...ASSET_PRESETS, ...(p.cfg.asset_presets || {}) };
    const presetName = a.asset_preset || p.rule.asset_preset || p.cfg.default_asset_preset || 'default';
    const preset = presets[presetName];
    if (!preset) throw new Error(`Unknown asset_preset ${presetName}. Presets: ${Object.keys(presets).join(', ')}`);
    const outDir = path.resolve(M.projectRoot(p.cwd), a.out_dir || preset.images_dir);
    if (!S.folderRule(outDir)) throw new Error(`out_dir is not inside an approved folder: ${outDir}`);
    const count = Math.min(Math.max(parseInt(a.count || 1, 10) || 1, 1), 8);
    const styles = { ...IMAGE_STYLES, ...(p.cfg.image_styles || {}) };
    if (a.style && !styles[a.style]) throw new Error(`Unknown style ${a.style}. Styles: ${Object.keys(styles).join(', ')}`);
    const refs = [...(a.reference_images || []), ...(a.variation_of ? [a.variation_of] : [])].map((r) => {
      const abs = path.resolve(r);
      if (!fs.existsSync(abs)) throw new Error(`Reference image not found: ${abs}`);
      return abs;
    });
    const name = String(a.name || a.prompt).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'image';
    const task = baseTask(a, p, {
      kind: 'image',
      title: a.title || `Image: ${String(a.prompt).slice(0, 70)}`,
      effort: checkEffort(a.effort || p.cfg.image_effort || 'low'),
      attach_images: refs,
      image: { prompt: a.prompt, count, out_dir: outDir, name, pattern: preset.naming, preset: presetName, style: a.style || null, target_size: a.target_size || null, fit: a.fit || 'cover' },
    });
    if (p.cfg.review_required !== false) task.review = 'pending';
    const brief = [
      'You are Codex, generating images for a Claude project through CodexBridge.',
      `Use your built-in image generation tool to create exactly ${count} image${count > 1 ? 's' : ''}.`,
      'Do not write code or scripts to draw images, and do not edit any files: CodexBridge collects the generated images itself.',
      a.variation_of ? 'The attached image is the original: make variations of it that keep its subject and composition unless the brief says otherwise.' : '',
      refs.length && !a.variation_of ? 'Use the attached image(s) as visual reference.' : '',
      a.target_size ? `They will be resized to ${a.target_size}; compose with that aspect ratio in mind.` : '',
      'When done, list each image with a one-line description of how it meets the brief.',
      '',
      memoryFor(a, p),
      a.style ? `--- STYLE: ${a.style} ---\n${styles[a.style]}\n` : '',
      '--- IMAGE BRIEF ---',
      a.prompt,
    ].filter((l) => l !== '').join('\n');
    launch(task, brief);
    return finishCall(task.id, a.wait_seconds, p.gate);
  },

  async codex_followup(a) {
    const parent = mustTask(a.task_id);
    if (!S.FINAL.includes(parent.status)) throw new Error(`Task ${parent.id} is still ${parent.status}; wait for it first.`);
    if (!parent.session_id) throw new Error(`Task ${parent.id} has no Codex session to continue (it may have failed to start).`);
    const gate = usageGate(S.loadConfig());
    const inherit = ['cwd', 'model', 'sandbox', 'requested_by', 'memory_project', 'network', 'branch', 'worktree', 'base_commit', 'repo', 'protected_paths', 'kind', 'image'];
    const task = {
      id: S.newId(),
      title: `Follow-up: ${String(a.prompt).trim().split('\n')[0].slice(0, 70)}`,
      status: 'queued',
      effort: checkEffort(a.effort || parent.effort),
      parent_task: parent.id,
      resume_session: parent.session_id,
      attach_images: (a.reference_images || []).map((r) => path.resolve(r)),
      created_at: S.now(),
    };
    for (const k of inherit) if (parent[k] !== undefined) task[k] = parent[k];
    if (parent.review) task.review = 'pending';
    launch(task, a.prompt);
    return finishCall(task.id, a.wait_seconds, gate);
  },

  async codex_status(a) {
    if (a.task_id) return { task: brief(mustTask(a.task_id)) };
    let list = S.listTasks().map(S.reconcile);
    if (a.active_only) list = list.filter((t) => !S.FINAL.includes(t.status));
    return {
      max_parallel: S.maxParallel(),
      codex_usage: (() => {
        const u = L.read();
        return u.known ? `${u.remaining_percent}% remaining, resets ${u.resets_at}` : 'unknown';
      })(),
      tasks: list.slice(0, a.limit || 10).map(brief),
    };
  },

  async codex_wait(a) {
    const t = await waitFor(a.task_id, a.timeout_seconds || 300);
    return { task: brief(t), note: hint(t) };
  },

  async codex_result(a) {
    const t = mustTask(a.task_id);
    const dir = S.taskDir(t.id);
    const out = {
      task: brief(t),
      final_report: readIf(path.join(dir, 'result.md')) || '(no final report yet)',
      ...activity(t.id),
      git: gitStatus(t),
      usage: t.usage || null,
      log_dir: dir,
      reminder:
        t.kind === 'image'
          ? 'Look at each image (Read the file) and check it against the brief before using it.'
          : 'Review the diff and run the tests yourself before telling anyone this work is done.',
    };
    if (t.commit) out.commit = t.commit;
    if (t.commit_error) out.commit_error = t.commit_error;
    if (t.snapshot) out.rollback = `Snapshot ${t.snapshot.slice(0, 10)} taken before the task; codex_rollback restores it.`;
    else if (t.snapshot_note) out.rollback = t.snapshot_note;
    if (t.kind === 'image') {
      out.images = t.images || [];
      out.image_index = t.image_index || null;
    }
    const bad = protectedViolations(t);
    if (bad.length) out.PROTECTED_PATHS_CHANGED = bad;
    if (a.include_log) out.stderr_tail = tail(path.join(dir, 'stderr.log'), 60);
    return out;
  },

  async codex_cancel(a) {
    const t = mustTask(a.task_id);
    if (S.FINAL.includes(t.status)) return { task: brief(t), note: 'Task already finished.' };
    fs.writeFileSync(path.join(S.taskDir(t.id), 'cancel.flag'), S.now());
    killTree(t.codex_pid);
    if (!S.isAlive(t.runner_pid)) S.updateTask(t.id, { status: 'cancelled', finished_at: S.now() });
    const after = await waitFor(t.id, 10);
    return { task: brief(after) };
  },

  async codex_rollback(a) {
    const t = mustTask(a.task_id);
    if (!S.FINAL.includes(t.status)) throw new Error(`Task is still ${t.status}; cancel it first.`);
    if (t.worktree) {
      return { note: `This task ran in worktree ${t.worktree} on branch ${t.branch}; your checkout was never touched. Use codex_cleanup with delete_branch=true to discard it.` };
    }
    if (!t.snapshot) throw new Error(t.snapshot_note || 'No snapshot was taken for this task.');
    const root = t.snapshot_repo;
    const later = S.listTasks().filter((x) => x.snapshot_repo === root && x.created_at > t.created_at && x.status !== 'cancelled');
    if (later.length && !a.force) {
      throw new Error(`Later Codex tasks also changed this repo (${later.map((x) => x.id).join(', ')}); rolling back would undo them too. Pass force=true to proceed.`);
    }
    const inSnap = new Set(git(root, ['ls-tree', '-r', '--name-only', t.snapshot]).split('\n').filter(Boolean));
    const nowUntracked = git(root, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
    const removed = [];
    for (const f of nowUntracked) {
      if (inSnap.has(f)) continue;
      fs.rmSync(path.join(root, f), { force: true });
      removed.push(f);
    }
    // Tracked files that are not in the snapshot were added by the task and committed or staged.
    const tracked = git(root, ['ls-files']).split('\n').filter(Boolean);
    for (const f of tracked) {
      if (inSnap.has(f)) continue;
      fs.rmSync(path.join(root, f), { force: true });
      removed.push(f);
    }
    execFileSync('git', ['-C', root, 'restore', `--source=${t.snapshot}`, '--worktree', '--', '.'], { windowsHide: true, stdio: 'ignore' });
    S.updateTask(t.id, { rolled_back_at: S.now() });
    M.write('project', t.memory_project || t.cwd, 'task-log', `${t.id} rolled back`, 'append', 'claude');
    return { restored_to: t.snapshot, removed_new_files: removed, git_status: git(root, ['status', '--short']) || '(clean)' };
  },

  async codex_limits() {
    const cfg = S.loadConfig();
    const g = L.guard(cfg);
    return {
      can_start_tasks: g.allowed,
      floor_percent: cfg.usage_floor_percent ?? 5,
      warn_percent: cfg.usage_warn_percent ?? 15,
      message: g.message || g.warning || null,
      stale: g.stale || null,
      ...g.usage,
    };
  },

  async codex_selftest() {
    const checks = [];
    const add = (name, ok, detail) => checks.push({ name, ok, detail });
    const codex = S.resolveCodex();
    try {
      const v = execFileSync(codex.cmd, [...codex.pre, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 30000, shell: !!codex.shell }).trim();
      add('codex cli', true, `${v} (${codex.pre[0] || codex.cmd})`);
    } catch (e) {
      add('codex cli', false, `Codex not runnable: ${e.message.split('\n')[0]}`);
    }
    let cfg;
    try {
      cfg = S.loadConfig();
      add('config', fs.existsSync(S.CONFIG_FILE), fs.existsSync(S.CONFIG_FILE) ? S.CONFIG_FILE : `Missing ${S.CONFIG_FILE}; copy config.example.json there.`);
    } catch (e) {
      add('config', false, e.message);
      cfg = { allowed_folders: [] };
    }
    const missing = cfg.allowed_folders.filter((f) => !fs.existsSync(f.path)).map((f) => f.path);
    add('approved folders', cfg.allowed_folders.length > 0 && !missing.length, cfg.allowed_folders.length ? (missing.length ? `Missing: ${missing.join(', ')}` : cfg.allowed_folders.map((f) => f.path).join(', ')) : 'None: no task can run until you add one.');
    const u = L.read();
    add('usage readable', u.known, u.known ? `${u.remaining_percent}% remaining, as of ${u.as_of}` : u.note);
    try {
      execFileSync('git', ['--version'], { windowsHide: true, stdio: 'ignore' });
      add('git', true, 'found');
    } catch {
      add('git', false, 'git not on PATH: worktree isolation and rollback are unavailable.');
    }
    try {
      execFileSync(cfg.python || 'python', ['-c', 'import PIL'], { windowsHide: true, stdio: 'ignore', timeout: 20000 });
      add('python + Pillow', true, 'image resizing available');
    } catch {
      add('python + Pillow', false, 'Image resizing (target_size) unavailable; everything else works.');
    }
    try {
      S.ensureDirs();
      const probe = path.join(S.HOME, '.probe');
      fs.writeFileSync(probe, 'x');
      fs.unlinkSync(probe);
      add('state folder writable', true, S.HOME);
    } catch (e) {
      add('state folder writable', false, e.message);
    }
    return { ok: checks.every((c) => c.ok || ['python + Pillow'].includes(c.name)), checks };
  },

  async codex_review(a) {
    const t = mustTask(a.task_id);
    if (!S.FINAL.includes(t.status)) throw new Error(`Task is still ${t.status}.`);
    if (!['approved', 'changes_requested', 'rejected'].includes(a.verdict)) {
      throw new Error('verdict must be approved, changes_requested or rejected.');
    }
    if (a.verdict === 'approved' && !String(a.tested || '').trim()) {
      throw new Error('Say how you tested it (tested) before approving.');
    }
    const u = S.updateTask(t.id, { review: a.verdict, review_notes: a.notes || null, review_tested: a.tested || null, reviewed_at: S.now() });
    M.write('project', t.memory_project || t.cwd, 'task-log', `${t.id} reviewed: ${a.verdict}${a.notes ? ` - ${a.notes}` : ''}`, 'append', 'claude');
    return { task: brief(u) };
  },

  async codex_templates() {
    return Object.fromEntries(Object.entries(TEMPLATES).map(([k, v]) => [k, { description: v.description, effort: v.effort, sandbox: v.sandbox }]));
  },

  async codex_usage(a) {
    let list = S.listTasks();
    if (a.since) list = list.filter((t) => t.created_at >= a.since);
    const sum = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0 };
    const byEffort = {};
    for (const t of list) {
      const u = t.usage || {};
      for (const k of Object.keys(sum)) sum[k] += u[k] || 0;
      byEffort[t.effort] = (byEffort[t.effort] || 0) + 1;
    }
    const out = {
      tasks: list.length,
      by_status: list.reduce((m, t) => ((m[t.status] = (m[t.status] || 0) + 1), m), {}),
      by_effort: byEffort,
      ...sum,
      total_tokens: sum.input_tokens + sum.output_tokens,
    };
    if (a.per_task) out.per_task = list.map((t) => ({ id: t.id, title: t.title, status: t.status, effort: t.effort, usage: t.usage || null }));
    return out;
  },

  async codex_cleanup(a) {
    const t = mustTask(a.task_id);
    if (!t.worktree) throw new Error('This task did not use a worktree.');
    if (!S.FINAL.includes(t.status)) throw new Error(`Task is still ${t.status}.`);
    if (fs.existsSync(t.worktree)) {
      const dirty = git(t.worktree, ['status', '--porcelain']);
      if (dirty && !a.force) throw new Error(`Worktree has uncommitted changes; review them or pass force=true:\n${dirty}`);
      execFileSync('git', ['-C', t.repo, 'worktree', 'remove', ...(a.force ? ['--force'] : []), t.worktree], { windowsHide: true, stdio: 'ignore' });
    }
    let branch = `kept ${t.branch}`;
    if (a.delete_branch) {
      execFileSync('git', ['-C', t.repo, 'branch', '-D', t.branch], { windowsHide: true, stdio: 'ignore' });
      branch = `deleted ${t.branch}`;
    }
    S.updateTask(t.id, { worktree_removed: true });
    return { removed: t.worktree, branch };
  },

  async memory_read(a) {
    const scopes = a.scope === 'all' ? ['global', 'project'] : [a.scope];
    const notes = [];
    for (const s of scopes) {
      if (s === 'project' && !a.project) continue;
      notes.push(...M.read(s, a.project, a.key));
    }
    return { notes };
  },

  async memory_write(a) {
    return M.write(a.scope, a.project, a.key, a.content, a.mode || 'replace', a.author || 'claude');
  },

  async memory_delete(a) {
    return { deleted: M.remove(a.scope, a.project, a.key) };
  },
};

function hint(t) {
  if (t.status === 'succeeded') {
    return 'Done. Call codex_result, check the diff and run the tests yourself, then record the outcome with codex_review.';
  }
  if (t.status === 'failed') return 'Failed. Call codex_result with include_log=true to see why.';
  if (t.status === 'cancelled') return 'Cancelled.';
  return 'Still working. Call codex_wait to block until it finishes, or codex_status to check later.';
}

// ---------- MCP stdio transport (newline-delimited JSON-RPC 2.0) ----------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    let result;
    switch (method) {
      case 'initialize':
        result = {
          protocolVersion: (params && params.protocolVersion) || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'codex-bridge', version: VERSION },
          instructions:
            'CodexBridge hands coding tasks to the Codex CLI on this PC. Assign with codex_assign, track with codex_status/codex_wait, review with codex_result. Always review and test Codex output yourself.',
        };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = { tools: TOOLS };
        break;
      case 'tools/call': {
        const name = params && params.name;
        const fn = handlers[name];
        if (!fn) throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
        try {
          const data = await fn((params && params.arguments) || {});
          result = { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
        } catch (e) {
          result = { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
        }
        break;
      }
      default:
        if (!isRequest) return; // notifications such as notifications/initialized
        throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    }
    if (isRequest) send({ jsonrpc: '2.0', id, result });
  } catch (e) {
    if (isRequest) send({ jsonrpc: '2.0', id, error: { code: e.code || -32603, message: e.message } });
  }
}

let pending = '';
let inflight = 0;
let ended = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  let nl;
  while ((nl = pending.indexOf('\n')) >= 0) {
    const line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    inflight++;
    handle(msg).finally(() => {
      inflight--;
      if (ended && !inflight) process.exit(0);
    });
  }
});
process.stdin.on('end', () => {
  ended = true;
  if (!inflight) process.exit(0);
});
