# CodexBridge

A Claude Code plugin that lets Claude hand coding and image tasks to **Codex** (OpenAI's coding
agent CLI) running on this PC, then track, review and undo them. Any Claude session with the
plugin (project coordinators, threads, the desktop app, the CLI) can use it, and a bundled skill
teaches Claude when and how.

- Background task queue (parallel runs, cancel, timeouts), tasks survive the Claude session
- Effort per task (low / medium / high / xhigh) and task templates
- **Approved folders**: you grant folders once in a config file; Claude cannot widen it
- **Usage floor**: reads Codex's real remaining allowance and refuses new work under 5%
- **Shared memory** between Claude and Codex, injected into every task
- **Review step**: Claude must review and test, and record a verdict
- Git worktree isolation (Codex works on its own branch), snapshots and one-step rollback
- Protected paths, dry-run planning
- **Image generation** with style presets, variations, resizing, and engine asset presets
  (Unreal, Unity, Godot, web, or your own)
- Finished-task notifications in Claude's next turn, usage stats, self-test

Design and findings: [docs/DESIGN.md](docs/DESIGN.md). Bundled skill:
[skills/codex-bridge/SKILL.md](skills/codex-bridge/SKILL.md).

## Requirements

Windows/macOS/Linux with Node 18+, git, and the Codex CLI signed in (`codex` works in a
terminal). Python with Pillow only for image resizing. **Nothing to configure in Codex**: model,
effort, sandbox and approvals are passed per task.

## Install

1. In PowerShell, from this folder:
   ```powershell
   .\install.ps1 -Folder "F:\Projects"
   ```
   This creates `~/.codex-bridge/config.json` with that folder approved and runs the self-test.
2. In Claude Code:
   ```
   /plugin marketplace add F:\Projects\CodexBridge
   /plugin install codex-bridge@codex-bridge-local
   ```
3. Restart Claude sessions so they load the tools. Try `/codex-bridge:codex-selftest`.

## Use

Just ask Claude, e.g. "have Codex add tests for the parser", "get Codex to make 4 forest
backgrounds for the game". Or the commands:

| Command | Does |
|---|---|
| `/codex-bridge:codex [effort] <task>` | Assign a task, wait, review |
| `/codex-bridge:codex-image <brief>` | Generate images into the project |
| `/codex-bridge:codex-status` | Usage left and recent tasks |
| `/codex-bridge:codex-selftest` | Check the setup |

## Configuration

Edit `~/.codex-bridge/config.json` (all keys optional except `allowed_folders`; full example in
[config.example.json](config.example.json)):

| Key | Default | Meaning |
|---|---|---|
| `allowed_folders` | none | Folders Codex may work in. Each: `path`, `network` (false), `allow_full_access` (false), `asset_preset`, `protected_paths` |
| `max_parallel` | 2 | Codex tasks running at once |
| `task_timeout_minutes` | 60 | Kill a task after this long |
| `default_model` | Codex's own | Model override for every task |
| `default_effort` | medium | Effort when Claude doesn't pick one |
| `templates` | | Per-template effort overrides, e.g. `{"review": {"effort": "high"}}` |
| `usage_floor_percent` | 5 | Refuse new tasks below this much Codex usage left |
| `usage_warn_percent` | 15 | Warn Claude below this |
| `review_required` | true | Mark tasks "review pending" until Claude records a review |
| `protected_paths` | | Globs Codex must not change (flagged if it does) |
| `memory.inject` / `memory.max_chars` | true / 12000 | Shared memory in Codex briefs |
| `image_effort` | low | Effort for image tasks |
| `default_asset_preset` | default | Where images go and how they're named |
| `image_styles` / `asset_presets` | | Your own style prompts and output presets |
| `python` | python | Python used for image resizing |

State lives in `~/.codex-bridge/` (`CODEX_BRIDGE_HOME` to move it): task logs, memory notes
(plain Markdown you can edit), worktrees, notifications.

## Tests

```powershell
npm test
```
runs the offline checks. `npm run test:codex` runs real Codex tasks (a few small ones and one
image; uses a little Codex allowance).
