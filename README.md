# CodexBridge

<img src=".claude-plugin/icon.png" alt="CodexBridge icon" width="96">

A Claude Code plugin that lets Claude hand coding and image tasks to **Codex** (OpenAI's coding
agent CLI) running on your own PC, then track, test, review, merge and undo them. Any Claude
session with the plugin (project coordinators, threads, the desktop app, the CLI) can use it,
and a bundled skill teaches Claude when to delegate and how to check the result.

Claude stays responsible for the work: every Codex task ends in a Claude review.

CodexBridge is an independent community plugin. It is not made, endorsed or supported by
OpenAI or Anthropic. "Codex" refers to the OpenAI Codex CLI, which you install and sign in to
yourself.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install, update, uninstall](#install-update-uninstall)
- [Approving folders](#approving-folders)
- [Using it](#using-it)
- [How a task runs](#how-a-task-runs)
- [Development helpers](#development-helpers)
- [Usage guard](#usage-guard)
- [Shared memory](#shared-memory)
- [Images](#images)
- [Safety model](#safety-model)
- [Privacy and data handling](#privacy-and-data-handling)
- [Dashboard](#dashboard)
- [Configuration reference](#configuration-reference)
- [Tool reference](#tool-reference)
- [Files and state](#files-and-state)
- [Tests](#tests)
- [Troubleshooting](#troubleshooting)
- [License](#license)

## Features

**Core**
- Background task queue: parallel runs (`max_parallel`), cancel, tasks survive the Claude
  session that started them.
- Effort per task (`low` / `medium` / `high` / `xhigh`) and task templates (bugfix, feature,
  tests, refactor, review, investigate).
- Smart routing: the bundled skill tells Claude which work suits Codex and which to keep.
- Finished-task notices at the start of Claude's next turn, token usage stats, self-test.

**Safety**
- **Follows Claude's project**: Codex works in the project Claude Code has open, and follows
  it when you switch projects. Anything else needs a folder you approve yourself.
- **Usage guard**: reads Codex's real remaining allowance and refuses new work under 5%.
- **Review step**: Claude must review, test and record a verdict before calling work done.
- Branch isolation (git worktrees), snapshots and one-step rollback, protected paths, dry runs,
  timeouts, stall and crash detection, no network listener.

**Development helpers**
- Auto test/lint after each task, with one automatic fix-up turn on failure.
- Parallel subtasks on separate branches, merged onto one integration branch.
- Second-opinion reviews of Claude's own changes.
- Pull requests from reviewed tasks (only after you say yes).
- Time/cost estimates, with an approval gate for large jobs.
- A local HTML dashboard.

**Images**
- Codex's built-in image model, with style presets, variations, references, resizing, and
  output presets for Unreal, Unity, Godot, web, or your own layout.

## Requirements

- Windows, macOS or Linux with **Node 18+** and **git**.
- The **Codex CLI**, signed in (`codex` works in a terminal).
- **Claude Code** (desktop app or CLI). The plugin drives programs on your own computer, so it
  does not work in Claude on the web, claude.ai chat or Cowork.
- Optional: Python with Pillow, only for resizing images.
- Optional: GitHub CLI (`gh`, signed in), only for opening pull requests.

Nothing needs configuring inside Codex: model, effort, sandbox and approvals are passed on the
command line for each task.

## Install, update, uninstall

**1. No folder setup needed.** Codex works in whatever project Claude Code has open, so a fresh
install works in any project. Approve extra folders only if you want Codex to reach outside the
current project (see [Approving folders](#approving-folders)).

**2. Install the plugin.** From the Claude plugin directory once it is listed there, or from
this repository inside Claude Code:

```
/plugin marketplace add Teknix420/codex-bridge
/plugin install codex-bridge@codex-bridge-local
```

Restart open Claude sessions, then run `/codex-bridge:codex-selftest`.

**Windows one-step install** from a clone (creates the config, runs the self-test, and
registers the clone as a local marketplace):

```powershell
.\install.ps1
```

(`-Folder "D:\Code"` also approves that folder for every session.)

then `.\install.ps1 -Update` after pulling changes.

**Uninstall:** `claude plugin uninstall codex-bridge`, then remove the marketplace you added
(`claude plugin marketplace remove codex-bridge-local`).
Delete `~/.codex-bridge` to remove all task history, memory and config.

## Approving folders

Codex works in two kinds of folder:

1. **The project Claude Code has open right now.** CodexBridge asks Claude Code for it each time
   a task starts (the MCP `roots/list` request, falling back to `CLAUDE_PROJECT_DIR`), so when you
   switch Claude to another project, Codex follows. A task that gives no `cwd` runs in that
   project's main folder. These tasks get the safe defaults: `workspace-write`, no network, never
   full access. A drive root or your home folder is never approved this way. Turn it off with
   `"follow_claude_project": false` in the config.
2. **Folders you approved yourself**, for anything outside the current project or to give a
   folder network access, full access, a `check_command` and so on. Your entry wins over the
   defaults above. Manage them yourself with:

```powershell
.\folders.ps1 list
.\folders.ps1 add "F:\Projects\MyGame"            # add --network and/or --full-access if needed
.\folders.ps1 network "F:\Projects\MyGame" on
.\folders.ps1 full-access "F:\Projects\MyGame" off
.\folders.ps1 remove "F:\Projects\MyGame"
```

Every change asks you to type `yes` in an interactive terminal. Claude and Codex run commands in
non-interactive shells, so the command refuses them. It is not exposed as a plugin tool, and the
skill tells Claude never to run it or edit the config. When a folder is refused, Claude asks you
to approve it. You can also edit `allowed_folders` in the config file by hand.

Each folder entry can carry `network` (Codex may use the network), `allow_full_access` (Codex may
run with no sandbox, only when you ask for it), `check_command`, `asset_preset` and
`protected_paths`.

## Using it

Ask Claude in plain words:

- "Have Codex add tests for the parser."
- "Split the settings rework into parallel Codex tasks."
- "Get a second opinion from Codex on my changes."
- "Make 4 forest backgrounds for the game with Codex."
- "How much Codex usage is left?" / "Show me the Codex dashboard."

Or use the slash commands:

| Command | Does |
|---|---|
| `/codex-bridge:codex [effort] <task>` | Assign a task, wait, review |
| `/codex-bridge:codex-image <brief>` | Generate images into the project |
| `/codex-bridge:codex-status` | Usage left and recent tasks |
| `/codex-bridge:codex-selftest` | Check the setup |

## How a task runs

`queued -> running -> succeeded | failed | cancelled`, then review:
`pending -> approved | changes_requested | rejected`.

1. **Gate:** the folder must be approved, the sandbox allowed for it, Codex usage above the
   floor, and large jobs approved by you (see [estimates](#estimates-and-approval-gate)).
2. **Brief:** standard rules and report format, shared memory, the template, then the task.
3. **Before running:** either a git worktree on branch `codex/<task id>` (isolation), or a
   snapshot of the folder for rollback.
4. **Running:** `codex exec` in a detached background process, non-interactive, inside its
   sandbox. Timeouts, a stall watchdog and dead-runner detection end hung tasks as `failed`.
5. **After running:** the check command (if any), worktree changes committed to the task
   branch, images collected, `MEMORY:` lines saved, the dashboard refreshed, and a notice
   queued for Claude.
6. **Review:** Claude reads `codex_result`, checks the diff, runs the tests, records
   `codex_review`, or sends `codex_followup` to continue the same Codex conversation.

## Development helpers

### Auto test/lint

Give any task a `check_command` (or set one per folder or globally). When Codex finishes,
CodexBridge runs it in the task folder. If it fails, Codex gets one automatic fix-up turn with
the failing output (`check_retries`, 0 to 3), and the check runs again. `codex_result` shows the
outcome under `check`. A check that still fails is flagged as `CHECK_FAILED`, never hidden.

### Parallel subtasks

`codex_split` takes 2 to 8 independent parts of one plan and starts each as its own worktree
task, all from the same commit. Each part is told what the others are, to avoid overlap. After
Claude reviews them, `codex_merge` merges the branches onto `codex/merge-<group>` in a separate
worktree. Conflicting parts are left out, with their files listed, and the check command runs on
the merged result. Your own checkout is never touched: Claude merges the integration branch
after reviewing it. `codex_cleanup` with the group removes all the worktrees.

### Second opinion

`codex_second_opinion` sends Claude's diff (uncommitted changes, or everything since a `base`
ref) to Codex for a read-only, high-effort review. Codex reports findings ranked by severity,
with file:line and a failing scenario. Claude treats them as leads to verify.

### Pull requests

`codex_pr` pushes a reviewed task's branch (or a merged group's integration branch) and opens a
GitHub PR with `gh`. It refuses unless the review is `approved` and Claude passes
`user_approved: true`, which the skill allows only after you say yes to that branch and remote.

### Estimates and approval gate

Every task records Codex usage before and after it runs. `codex_estimate` gives the median
minutes, tokens and share of usage for past tasks of the same effort (built-in guesses until
there are three). A task or split over the `approval_gate` (default: `xhigh` effort, over 45
minutes, or over 10% of usage) is refused until you approve it.

## Usage guard

CodexBridge reads the newest `rate_limits` snapshot from Codex's own session logs
(`~/.codex/sessions`, the same numbers Codex's `/status` shows), takes the tightest window, and
treats a window whose reset time has passed as fresh.

- Under `usage_floor_percent` (default 5%), new tasks are refused with the reset time, and
  queued tasks re-check before they start.
- Under `usage_warn_percent` (default 15%), results carry a warning so Claude saves Codex for
  the jobs that need it.

The snapshot refreshes whenever any Codex session runs a turn; its age is reported.

## Shared memory

Plain Markdown notes, one file per key, that you can read and edit too:
`~/.codex-bridge/memory/global/*.md` and `memory/projects/<repo>/*.md`. They are injected into
every Codex brief (up to `memory.max_chars`).

- Claude saves lasting facts with `memory_write` (conventions, build commands, decisions).
- Codex adds lines starting `MEMORY:` to its report; they are saved to `codex-learnings`.
- Every task and review is appended to `task-log`.

Never put secrets in memory.

## Images

`codex_image` with the project folder generates images with Codex's built-in model and saves
them into the project:

- `asset_preset` chooses the folder and naming: `default` (`assets/codex-images`), `unreal`
  (`Content/Generated/Textures`, `T_Name_01`), `unity`, `godot`, `web`, or your own.
- `style` presets: `cinematic-dark`, `game-concept`, `ui-icon`, `pixel-art`,
  `texture-tileable`, or your own `image_styles`.
- `count` (1 to 8), `variation_of`, `reference_images`, `target_size` with `fit`.
- Every image and its prompt is logged in `_codex_images.jsonl` beside the files.

## Safety model

- **Folders:** the project Claude Code has open (asked of Claude Code at task time, never from a
  tool argument), plus folders you approved yourself (see above). Paths outside them are refused.
- **Sandbox per task:** `workspace-write` by default (writes only in the task folder, network
  off unless the folder allows it). `danger-full-access` is refused unless the folder entry has
  `allow_full_access`.
- **No prompts mid-task:** Codex runs with approvals off, so anything its sandbox blocks just
  fails instead of waiting for a click.
- **Protected paths:** globs Codex is told not to touch, checked after the run;
  `codex_result` flags changes as `PROTECTED_PATHS_CHANGED`.
- **Rollback:** a snapshot before each non-worktree task in a git repo; `codex_rollback`
  restores it and removes files the task added. It refuses if a later task touched the same
  repo, unless forced.
- **Branch isolation:** worktree tasks never touch your checkout.
- **Publishing:** nothing is pushed or published unless you approve a PR.
- **Access:** the plugin's server talks only over stdio to the Claude process that started it.
  There is no network listener, so only Claude sessions on this PC with the plugin enabled can
  submit tasks.
- **Review gate:** tasks stay "review pending" until Claude records a verdict, and approval
  requires saying what was tested.

## Privacy and data handling

Everything below happens on your own computer. CodexBridge has no server, no telemetry, no
analytics and no network listener of its own.

**What it runs**
- The **Codex CLI** (`codex exec`), with the task prompt you or Claude wrote, in an approved
  folder. Codex sends that prompt, and the files it reads, to OpenAI under your own Codex
  account and OpenAI's terms. This is the only way task content leaves your computer.
- **git**, to make worktrees, snapshots, commits and rollbacks in your repositories.
- **git push** and the **GitHub CLI** (`gh`), only for `codex_pr`, only after a task was
  approved and you said yes. They push the task branch and open a pull request with your own
  git and `gh` sign-ins.
- **Python** with Pillow (`server/imgtool.py`), only to resize generated images.
- The check command you set (`check_command`, such as `npm test`), run through your shell
  after a task, only if you configured one.

**What it reads**
- `~/.codex-bridge/config.json` (your settings and approved folders).
- Codex's own session logs in `~/.codex/sessions/`, only to read the `rate_limits` field so the
  usage guard knows how much allowance you have left. Nothing from them is sent anywhere.
- Images Codex generated, from `~/.codex/generated_images/`, to copy them into your project.

**What it stores** (in `~/.codex-bridge/`, plain files you can read or delete)
- For each task: the prompt, Codex's event log and final message, check logs and the review
  verdict. Kept until you run `codex_cleanup` or delete the folder.
- Shared Claude/Codex memory notes you or Claude wrote, kept until deleted.
- A generated `dashboard.html`.

**What it sends**
- Nothing by itself. Task content reaches OpenAI only through the Codex CLI, and GitHub only
  through `git push` and `gh` when you approve a pull request. It never reads or forwards API keys or tokens;
  Codex and `gh` use their own sign-ins.

**Who can use it**
- Only Claude sessions on your computer with the plugin enabled: the server talks over stdio to
  the Claude process that started it. It is a developer tool and is not intended for children.

## Dashboard

A self-contained local HTML page with every task (status, review, check result, tokens,
errors), the usage gauge, an image gallery and a memory browser. It is rewritten after every
task and reloads itself every 30 seconds.

```powershell
npm run dashboard          # prints the path, ~/.codex-bridge/dashboard.html
```

Claude can also produce it with `codex_dashboard`.

## Configuration reference

`~/.codex-bridge/config.json` (`CODEX_BRIDGE_HOME` moves the whole folder). All keys are
optional. A full example is in
[config.example.json](config.example.json).

| Key | Default | Meaning |
|---|---|---|
| `follow_claude_project` | true | Let Codex work in the project Claude Code has open (workspace-write, no network) and default `cwd` to it |
| `allowed_folders` | none | Extra folders Codex may work in. Each: `path`, `network` (false), `allow_full_access` (false), `check_command`, `asset_preset`, `protected_paths` |
| `max_parallel` | 2 | Codex tasks running at once |
| `default_sandbox` | workspace-write | Sandbox when Claude doesn't pick one: `workspace-write` or `read-only` (full access is never a default) |
| `default_isolation` | none | `worktree` runs every task on its own branch unless Claude asks otherwise; falls back to `none` outside a git repo |
| `keep_task_days` | 0 (keep all) | Delete finished task records older than this (checked at startup and every 6 hours). Clean worktrees go with them; branches and worktrees with uncommitted changes are kept |
| `task_timeout_minutes` | 60 | Stop a task after this long |
| `stall_minutes` | 20 | Stop a task whose Codex prints nothing for this long (0 turns it off) |
| `default_model` | Codex's own | Model override for every task |
| `default_effort` | medium | Effort when Claude doesn't pick one |
| `max_effort` | none | Highest effort any task may use; higher requests (including templates like `review`) are lowered to it, and the task says so |
| `templates` | | Per-template effort overrides, e.g. `{"review": {"effort": "high"}}` |
| `check_command` | none | Test/lint command run after every task |
| `check_retries` | 1 | Automatic fix-up turns when the check fails (0 to 3) |
| `check_timeout_minutes` | 10 | Time limit for one check run |
| `approval_gate` | `{"efforts":["xhigh"],"max_minutes":45,"max_usage_percent":10}` | Jobs over these need your OK; `"enabled": false` turns it off |
| `usage_floor_percent` | 5 | Refuse new tasks below this much Codex usage left |
| `usage_warn_percent` | 15 | Warn Claude below this |
| `stale_usage_minutes` | 180 | Say the usage reading is out of date when it is older than this (0 turns it off) |
| `review_required` | true | Mark tasks "review pending" until Claude records a review |
| `protected_paths` | `.env`, `**/*.pem`, `**/secrets/**` | Globs Codex must not change (flagged if it does) |
| `memory.inject` / `memory.max_chars` | true / 12000 | Shared memory in Codex briefs |
| `image_effort` | low | Effort for image tasks |
| `default_asset_preset` | default | Where images go and how they're named |
| `image_styles` / `asset_presets` | | Your own style prompts and output presets |
| `python` | python | Python used for image resizing |

## Tool reference

| Tool | Purpose |
|---|---|
| `codex_assign` | Start a coding task (effort, template, isolation, sandbox, dry run, check command) |
| `codex_split` / `codex_merge` | Parallel subtasks on separate branches, then one integration branch |
| `codex_second_opinion` | Read-only Codex review of Claude's diff |
| `codex_pr` | Push a reviewed branch and open a PR (needs your yes) |
| `codex_estimate` | Time, tokens and usage estimate; says if approval is needed |
| `codex_image` | Generate images into the project |
| `codex_followup` | Continue a finished task's Codex conversation |
| `codex_status` / `codex_wait` | Track tasks (wait up to 540 s per call) |
| `codex_result` | Report, commands, changed files, diff, check result, images, protected-path flags |
| `codex_review` | Record Claude's verdict |
| `codex_cancel` / `codex_rollback` / `codex_cleanup` | Stop, undo, remove worktrees (one task or a group) |
| `codex_limits` / `codex_usage` | Remaining allowance vs floor; token totals |
| `codex_dashboard` | Write the HTML dashboard |
| `codex_templates` / `codex_selftest` | Template list; setup check |
| `memory_read` / `memory_write` / `memory_delete` | Shared Claude/Codex notes |

## Files and state

```
server/server.js      MCP server (stdio, no dependencies)
server/runner.js      detached per-task runner: queue slot, codex exec, check, commit, notify
server/store.js       task files, config, lock
server/limits.js      usage guard
server/memory.js      shared memory
server/dashboard.js   HTML dashboard
server/templates.js   task templates
server/imgtool.py     image resizing
scripts/folders.js    approved-folder manager (folders.ps1 wraps it)
hooks/notify.js       tells Claude about finished tasks
skills/, commands/    the bundled skill and slash commands
```

State in `~/.codex-bridge/`: `config.json`, `tasks/<id>/` (task.json, prompt.md,
events.jsonl, result.md, check.log, stderr.log, runner.log), `groups/`, `memory/`,
`worktrees/`, `notifications.jsonl`, `dashboard.html`.

## Tests

```powershell
npm test
```

runs the offline checks, including every development helper against a fake Codex
(`test/fake-codex.js`), so it spends no Codex usage. `npm run test:codex` runs real Codex tasks
(a few small ones and one image; it uses a little of your allowance).

## Troubleshooting

- `codex_selftest` (or `/codex-bridge:codex-selftest`) checks Codex, config, folders, usage
  data, git, Python and the state folder.
- A failed task: `codex_result` with `include_log: true`, or read
  `~/.codex-bridge/tasks/<id>/runner.log`.
- "Folder not approved": the folder is outside the project Claude Code has open. Open that
  project in Claude Code, or run `.\folders.ps1 add "<folder>"` yourself.
- "Codex usage is at N% remaining": wait for the reset time it gives, or let Claude do the work.
- Design notes and findings about the Codex CLI: [docs/DESIGN.md](docs/DESIGN.md).

## License

[MIT](LICENSE). Copyright (c) 2026 Pastor Gray.
