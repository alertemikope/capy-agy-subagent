---
name: agy-subagent
description: Delegate a well-scoped coding task to the person's official Antigravity CLI (agy, Gemini/Claude models on their Google account) running on their own machine, then verify its diff. Use when the person asks to use agy/Antigravity/Gemini as a subagent, or wants a second coding agent on a self-contained change in a local repository.
---

# Delegate coding work to Antigravity (agy)

agy is Google's official Antigravity CLI. This plugin drives the person's own signed-in `agy` over the Agent Client Protocol (`agy acp --sandbox`), scoped to one workspace directory, and returns agy's summary, the files it changed this turn (`files_changed`) and a cumulative `git diff --stat` against HEAD (`diff_stat_vs_head`). agy never commits: you review and commit.

## When to delegate

- Good fits: a self-contained edit, bug fix, refactor, test or doc change in one repository that you can describe completely in one prompt; a parallel second implementation or review while you work on something else; the person explicitly asks for agy/Antigravity/Gemini.
- Do it yourself instead when the task needs Capy tools (PRs, issues, Slack, Drive), credentials, network access, git operations, or several repositories, or when explaining it would take longer than doing it.
- agy runs on the person's personal quota. Keep at most two runs at once and do not batch many runs.

## Where it works

agy is installed and signed in only on the person's own computer. Use this from a thread whose workspace is on that device. Never install agy or sign it in on a cloud machine, never ask for or touch its credentials (`~/.gemini`, the Keychain), and never pass `--dangerously-skip-permissions`.

## Two ways to call it

On a paired device, which is the normal case because agy lives there, use **B. CLI**. As of Capy desktop 0.13 (December 2026), device threads do not load plugin STDIO servers or plugin skills, so the MCP tools are absent there. Check with `search({ query: "agy", namespace: "agy" })`. If it returns nothing, go straight to the CLI.

**A. MCP tools** (only when tools such as `agy__agy_run` / `tools.agy.agy_run` are actually listed): `agy_run` starts a run and returns within about 50 s. While `status` is `running`, call `agy_wait` with the `run_id`. When the result lists `pending_requests`, answer each one with `agy_decide`. Use `agy_follow_up` for another turn in the same session, `agy_cancel` to stop, `agy_models` for model ids, and `agy_doctor` to diagnose.

**B. CLI through bash** (the device route; always works where agy is signed in):

```bash
AGY="npx -y -p github:alertemikope/capy-agy-subagent capy-agy"   # no install needed
# or once: npm install -g github:alertemikope/capy-agy-subagent && AGY=capy-agy
$AGY doctor                     # binary signed by Google, signed in, ACP ok
$AGY run --cwd /abs/path/to/repo --prompt-file /tmp/agy-task.md > /tmp/agy-result.json 2> /tmp/agy-progress.log
$AGY run --cwd /abs/path/to/repo --session <session_id> "Follow-up instructions" > /tmp/agy-result-2.json
```

Runs take minutes, so start `capy-agy run` as a background bash operation and wait on it instead of blocking. It streams progress to stderr and prints a JSON result to stdout. Exit codes: 0 completed, 1 failed, 130 cancelled. A `--session` follow-up keeps the session's model, context and `run_id`, and continues the `turn` count. Useful flags: `--model <id>` (see `$AGY models`, e.g. `gemini-4-neon-high`, `claude-sonnet-5-5-medium`), `--effort`, `--plan`, `--policy read-only` for analysis or review tasks, `--timeout <minutes>`, and `--approve-asks`. The CLI has no caller to ask, so it denies anything the policy would escalate unless you pass `--approve-asks`; pass it only when the task really needs unlisted commands.

## Write the prompt

agy does not see your conversation. Give it the goal, the exact files or area, the constraints (style, what must not change), and how to verify (the test command). The plugin already tells agy to stay in the workspace, leave git alone and end with a summary. Write long prompts to a file and use `--prompt-file`.

## Permission policy

- `workspace` (default):
  - Approves reads and edits inside `cwd` (and `add_dirs`), plus allowlisted build, test, lint and read-only git commands.
  - Denies paths outside the workspace, sensitive files (`.env`, keys), git or gh mutations, sudo, credential stores and publishing.
  - Escalates anything else as a pending request.
- `read-only`: reads only.
- `trusted`: also approves other workspace commands. Paths and the deny list still apply.
- `agy acp --sandbox` (default) limits agy's terminal to the workspace and tmp, with no network. Pass `sandbox: false` / `--no-sandbox` only when the task needs network.
- **What the policy actually sees.** agy only asks the bridge about actions its own settings do not already allow. In practice that means edits and unusual commands. Reads and most sandboxed commands (tests, `python3 -c`, `git status`) run under agy's own rules without a request, and the result's `actions` list marks those calls with "no permission request". The policy is a guardrail plus the sandbox, not a guarantee. That is why the diff review below is mandatory.
- Answer pending requests by what the task needs. Deny anything outside scope. An unanswered request is denied after 120 s.
- agy usually ends its turn after a denial. Send a follow-up if it should continue another way.

## Verify before you trust it (always)

1. Read the `summary`, `files_changed`, `diff_stat_vs_head`, `actions` and `permissions` in the result. The summary may come back in the language of the person's agy settings. Check for a `warning` field: `HEAD moved` means agy touched git, so inspect `git log`.
2. Run `git status` and `git diff` yourself and review every hunk the way you would review a colleague's diff. agy's summary is a claim, not proof.
3. Run the relevant tests, typecheck or lint yourself.
4. Fix small issues directly, or send a precise `agy_follow_up` / `--session` follow-up. Then commit with your normal workflow.
5. Report to the person what agy did, which model it used (`model.confirmed`), and what you verified.

## Troubleshooting

- "not found on PATH": agy is not installed on this machine. Ask the person to install it from https://antigravity.google/docs/cli.
- "not signed in": ask the person to run `agy` in a terminal (use a terminal request), then retry.
- "Refusing to run ... not code-signed by Google": the binary on PATH is not the official agy. Stop and tell the person.
- Quota or rate-limit errors come from the person's Google plan. `agy usage` shows what remains. Wait instead of retrying in a loop.
