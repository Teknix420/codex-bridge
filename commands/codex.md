---
description: Hand a task to Codex on this PC (CodexBridge). Usage: /codex-bridge:codex [effort] <task>
argument-hint: "[low|medium|high|xhigh] <what Codex should do>"
---

Use the codex-bridge skill. Hand this task to Codex with `codex_assign`, working in the current
project folder (absolute path). If the first word is an effort level, use it; otherwise pick one
per the skill. Check `codex_limits` first. Then wait for it, review the result, test it, and
record the review before reporting back.

Task: $ARGUMENTS
