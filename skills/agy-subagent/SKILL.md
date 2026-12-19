---
name: agy-subagent
description: Use when the person asks to use agy, Antigravity or Gemini as a coding subagent, or wants a second coding agent on a self-contained change in a repo. Delegates the task to their official, signed-in Antigravity CLI (agy), through the local CLI in your own folder when agy is signed in on this machine, otherwise through the remote agy MCP tools (returns a diff to apply), then you verify agy's diff.
---

# Delegate coding work to Antigravity (agy)

agy is Google's official Antigravity CLI. The bridge from alertemikope/capy-agy-subagent drives the person's own signed-in `agy` over the Agent Client Protocol (`agy acp --sandbox`), inside one workspace, and returns agy's summary and its changes. agy never commits; you review and commit.

There are two routes. Choose like this:

1. **Local CLI (default).** If agy is installed and signed in on the machine your workspace is on, use the CLI and let agy work directly in your folder. Check once per thread with `npx -y -p github:alertemikope/capy-agy-subagent#v0.2.1 capy-agy doctor`: `signed_in: true` and `acp: "ok"` mean use this route. See "CLI route".
2. **Remote MCP tools (fallback, or when the person asks for them).** Use them when the local doctor reports agy missing or not signed in, or when the person explicitly asks for the remote/pi-linux agy. The person hosts the agy server on their own Linux box; agy works there in a throwaway git worktree of an allowlisted repository and you get a unified diff back to apply. **Detect them** by calling the repos tool: `tools.agyremote.agyRepos({})` succeeding means the remote route is available (search results are incomplete: neither `search({ query })` nor `search({ namespace: "agyremote" })` reliably lists all 12 tools, but unlisted ones still work). Capy exposes MCP tools camelCased under the server key the person chose, so on this person's setup they are `tools.agyremote.agyRepos`, `agyRun`, `agyWait`, `agyDecide`, `agyFollowUp`, `agyDiff`, `agyPush`, `agyCancel`, `agyClose`, `agyList`, `agyModels`, `agyDoctor` (other hosts show the raw names `agy_repos`, `agy_run`, …). Its run tool takes `repo`, not `cwd`. Below, names are written camelCase; arguments keep their snake_case names (`task_id`, `wait_seconds`, …). Every tool returns its result as JSON text: `JSON.parse` it before reading fields (and especially before writing `diff` to a file, so you never write the JSON envelope).

Never install or sign in agy on a Capy cloud machine, and do not start cloud threads or subagents just to reach agy.

## When to delegate

- **Good fits:**
  - A self-contained edit, bug fix, refactor, test or doc change in one repository that you can describe completely in one prompt.
  - A parallel second implementation or review.
  - The person explicitly asks for agy, Antigravity or Gemini.
- **Do it yourself instead** when the task needs Capy tools (PRs, issues, Slack, Drive), credentials, network access, git operations, or several repositories, or when explaining it would take longer than doing it.
- **Quota:** agy runs on the person's personal quota. Keep at most two runs at once, and do not batch many runs.

## Remote route (MCP tools, fallback)

1. `tools.agyremote.agyRepos({})` lists the allowlist (`owner/name`, `default_base`, `push`). If your repo is not on it, use the CLI route or ask the person to add it on the server (`sudo bash /opt/capy-agy-subagent/deploy/install.sh --repo owner/name`, then a deploy key). Do not try to work around the allowlist.
2. Find what the server can fetch: `base` must be a **pushed** branch or full commit sha (`git rev-parse HEAD` if it is pushed, else `git merge-base HEAD origin/main`). Send local work that is not on the remote as `patch`: `git diff --binary <base> > ~/.capy/work/agy-<task>/caller.patch` (includes uncommitted changes to tracked files; `git add -N` new files first so they are included), then read that file into the `patch` argument. Don't paste bash tool output, which ends with a "Command exited" footer. Max 5 MB.
3. `tools.agyremote.agyRun({ repo, base, patch?, prompt, model?, effort?, policy?, timeout_minutes?, wait_seconds: 45 })`. Each call returns within about 50 s, and a small task is often already `completed` in the first response, so check `status` first. While `status` is `preparing` or `running`, call `agyWait({ task_id, wait_seconds: 45 })`. Answer `pending_requests` with `agyDecide({ task_id, request_id, choice: "allow" | "deny" | optionId })` (denied after 120 s). For long runs, a `wait` between polls is fine; the task keeps running on the server.
4. When the turn ends, the result has `summary`, `diff`, `diff_chars`, `diff_stat`, `files_in_diff`, `diff_truncated`, `base_sha`, `caller_patch_applied`, `byproducts_excluded` (by-products such as `__pycache__/` that were left out of the diff) and `how_to_apply`. `agyDoctor` reports `signature: "unchecked"` on Linux; that is expected, because the Google code-signature check exists only on macOS. If `diff_truncated` is true, fetch the whole diff with `agyDiff({ task_id, offset, limit })`.
5. **Apply it** in your checkout at `base_sha` (with the same uncommitted changes you sent as `patch`): write `diff` verbatim to a file in `~/.capy/work/agy-<task>/agy.diff` (with `tools.capy.write`, not an echo that could mangle it), then `git apply --check agy.diff && git apply agy.diff`. If your checkout moved, try `git apply --3way agy.diff`. Never apply a diff you have not read.
6. Follow-ups: `agyFollowUp({ task_id, prompt })` keeps agy's context and worktree; the next diff is cumulative from base, so revert the previous one (`git apply -R`) or apply only the new hunks.
7. Finish with `agyClose({ task_id })` once applied (idle tasks are deleted after 24 h anyway). `agyPush({ task_id })` pushes a new `agy/<task>` branch instead, only when the person wants a branch and the repo allows it.
8. `agyDoctor` shows sign-in, limits and the allowlist; `agyModels` the models. At most 2 tasks run at once on the server.

Then do "Verify before you trust it" below on your local checkout.

## CLI route: where it works

agy is installed and signed in only on the person's own computer, so use this from a thread whose workspace is on that device.

- Never install agy or sign it in on a cloud machine.
- Never touch its credentials (`~/.gemini`, the Keychain).
- Never pass `--dangerously-skip-permissions`.

## CLI route: how to call it

This is the default route whenever the local doctor is healthy. As of Capy desktop 0.13 (December 2026), device threads do not load plugin STDIO servers, so the CLI through bash is the local route. If `tools.agy.agy_run` is listed but takes `cwd` instead of `repo`, it is the local stdio server: see "Local MCP tools" below.

```bash
AGY="npx -y -p github:alertemikope/capy-agy-subagent#v0.2.1 capy-agy"   # pinned; about 6 s cold start, cached afterwards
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

**Local MCP tools** (stdio server, `agy_run` takes `cwd`), only where they are actually listed:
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
