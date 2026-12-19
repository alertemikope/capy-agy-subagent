---
name: agy-subagent
description: Use when the person asks to use agy, Antigravity or Gemini as a coding subagent, or wants a second coding agent on a self-contained change in a local repo. Delegates the task to their official, signed-in Antigravity CLI (agy) on their own machine, then you verify agy's diff.
---

# Delegate coding work to Antigravity (agy)

agy is Google's official Antigravity CLI. The `capy-agy` bridge from alertemikope/capy-agy-subagent drives the person's own signed-in `agy` over the Agent Client Protocol (`agy acp --sandbox`). It keeps agy inside one workspace directory and returns agy's summary and the files it touched. agy never commits; you review and commit.

## When to delegate

- **Good fits:**
  - A self-contained edit, bug fix, refactor, test or doc change in one repository that you can describe completely in one prompt.
  - A parallel second implementation or review.
  - The person explicitly asks for agy, Antigravity or Gemini.
- **Do it yourself instead** when the task needs Capy tools (PRs, issues, Slack, Drive), credentials, network access, git operations, or several repositories, or when explaining it would take longer than doing it.
- **Quota:** agy runs on the person's personal quota. Keep at most two runs at once, and do not batch many runs.

## Where it works

agy is installed and signed in only on the person's own computer, so use this from a thread whose workspace is on that device.

- Never install agy or sign it in on a cloud machine.
- Never touch its credentials (`~/.gemini`, the Keychain).
- Never pass `--dangerously-skip-permissions`.

## How to call it

**On a paired device, use the CLI through bash.** As of Capy desktop 0.13 (December 2026), device threads do not load plugin STDIO servers, so there are no MCP tools there. If `search({ query: "agy", namespace: "agy" })` does list `tools.agy.agy_run`, see "MCP tools" below.

```bash
AGY="npx -y -p github:alertemikope/capy-agy-subagent#v0.1.4 capy-agy"   # pinned; about 6 s cold start, cached afterwards
W=~/.capy/work/agy-<short-task-name>; mkdir -p "$W"   # per-task folder; don't share /tmp across threads
$AGY doctor        # expect signature "google", signed_in true, acp "ok"
```

1. Write the prompt to `$W/task.md`. See "Write the prompt" below.
2. Start the run as a **background** bash operation, then wait on it. Runs take minutes.
   ```bash
   $AGY run --cwd /abs/path/to/repo --prompt-file "$W/task.md" > "$W/result.json" 2> "$W/progress.log"
   ```
   Progress streams to `progress.log` and the JSON result goes to `result.json`. Exit codes: 0 completed, 1 failed, 130 cancelled.
3. To follow up in the same agy session, keeping its context, model, `run_id` and `turn` count:
   ```bash
   $AGY run --cwd /abs/path/to/repo --session <session_id> "Precise follow-up" > "$W/result-2.json" 2>> "$W/progress.log"
   ```

Flags:
- `--model <id>` (list them with `$AGY models`, e.g. `gemini-4-neon-high`, `claude-sonnet-5-5-medium`) and `--effort low|medium|high|xhigh`.
- `--plan` makes agy plan before it acts.
- `--policy read-only` for analysis or review tasks.
- `--timeout <minutes>` (default 30).
- `--no-sandbox` only when the task needs network.
- `--approve-asks`: the CLI has no caller to ask, so by default it denies anything the policy would escalate. Pass this flag only when the task really needs unlisted commands.

**Result fields:**
- **Status:** `status`, `stop_reason`, `error`.
- **Run identity:** `run_id`, `session_id`, `turn`, `title`, `backend` (`acp` or `headless`), `cwd`, `policy`, `sandbox`.
- **Model:** `model.confirmed` (the model and thinking level agy actually used).
- **Output:** `elapsed_seconds` and `summary` (agy's own words, which may be in the person's language).
- **Files:**
  - `files_edited_by_agy`: from agy's edit tool calls.
  - `files_changed`: git, this turn.
  - `diff_stat_vs_head` and `git_status`: git, cumulative.
  - `git_error`: present when git could not be read.
- **Activity:**
  - `actions`: tool calls, with ones agy ran under its own rules marked "no permission request".
  - `permissions`: every decision the bridge made.
  - `warning`: for example "HEAD moved".
  - `usage`.

**MCP tools**, only where they are actually listed:
- `agy_run` takes the same options as the CLI and returns within about 50 s.
- While `status` is `running`, call `agy_wait`.
- Answer each `pending_requests` entry with `agy_decide`, using `allow`, `deny`, or an `optionId` for agy's questions. Unanswered requests are denied after 120 s.
- Also available: `agy_follow_up`, `agy_cancel`, `agy_models`, `agy_doctor`.

## Write the prompt

agy does not see your conversation. Give it:
- the goal,
- the exact files or area,
- the constraints (style, what must not change),
- how to verify (the exact test command).

The bridge already tells agy to stay in the workspace, leave git alone, and end with a summary in the prompt's language using plain file paths.

## Permission policy (what it does and does not cover)

- `workspace` (default):
  - Approves reads and edits inside `--cwd` (and `--add-dir`), plus allowlisted build, test, lint and read-only git commands.
  - Denies paths outside the workspace, sensitive files (`.env`, keys), git and gh mutations, sudo, credential stores and publishing.
  - Escalates anything else: the CLI denies it, the MCP server turns it into a pending request.
- `read-only`: reads only.
- `trusted`: also approves other workspace commands. The deny list and workspace paths still apply.
- **The bridge only sees what agy asks about.** agy's own settings plus `--sandbox` (terminal limited to the workspace and tmp, no network) let it run reads and most commands, such as tests, `python3 -c` or `git status`, without asking; `actions` marks those. The policy is a guardrail, so the review below is mandatory.
- **After a denial**, agy usually ends its turn. Send a follow-up if it should continue another way.

## Verify before you trust it (always)

1. **Read the result.** Check `summary`, `files_edited_by_agy`, `files_changed`, `diff_stat_vs_head`, `actions` and `permissions`. If there is a `warning` (`HEAD moved` means agy touched git), inspect `git log`. If there is a `git_error`, rely on your own git commands.
2. **Review the diff yourself.** Run `git status` and `git diff` and review every hunk. agy's summary is a claim, not proof. Expect untracked by-products of agy's test runs (`__pycache__/`, `.pytest_cache/`, build output). Leave them out of the commit and delete them if they are not ignored.
3. **Run the checks yourself:** the relevant tests, typecheck or lint.
4. **Fix or follow up.** Fix small issues directly, or send a precise `--session` follow-up (`agy_follow_up` on MCP). Then commit with your normal workflow.
5. **Report to the person:** what agy did, the model it used (`model.confirmed`), and what you verified.

## Troubleshooting

- **"not found on PATH":** agy is not installed on this machine. Ask the person to install it from https://antigravity.google/docs/cli.
- **"not signed in":** ask the person to run `agy` in a terminal (a terminal request), then retry.
- **"Refusing to run ... not code-signed by Google":** the binary on PATH is not the official agy. Stop and tell the person.
- **Quota or rate-limit errors:** these come from the person's Google plan, and `agy usage` shows what remains. Wait instead of retrying in a loop.
