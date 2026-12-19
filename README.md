# capy-agy-subagent

Use Google's official **Antigravity CLI (`agy`)** as a coding subagent from [Capy](https://capy.ai) threads and Captains.

A Capy agent hands a self-contained coding task to the `agy` that is installed and signed in on your own machine. The plugin talks to agy over the [Agent Client Protocol](https://agentclientprotocol.com) (`agy acp --sandbox`), keeps agy inside one workspace directory, and returns:

- agy's summary,
- the files it changed in this turn and a cumulative `git diff --stat` against HEAD,
- every permission decision it made.

The Capy agent then reviews the diff, runs the tests and commits. agy never commits.

It ships four things:

- **Remote MCP server** (`capy-agy-remote`, new in v0.2). A Streamable HTTP MCP server with bearer-token auth that you host on one always-on Linux box (behind Caddy on your domain). agy runs **there**: each task gets a fresh git worktree of an allowlisted repository, and the tools return agy's summary plus a unified diff that the caller applies with `git apply`. This is the route that gives **every** Capy thread (paired devices and cloud) native agy tools, because Capy device threads only use remote MCP servers. See [Remote mode](#remote-mode-v02).
- **MCP stdio server** (`agy`). Tools: `agy_run`, `agy_wait`, `agy_decide`, `agy_follow_up`, `agy_cancel`, `agy_list`, `agy_models`, `agy_doctor`. Every call returns within about 55 s, so a long agy turn never blocks a single tool call.
- **CLI** (`capy-agy`). It prints a JSON result for bash use, which suits background operations on long turns and machines where plugin MCP servers do not run.
- **Skill** (`skills/agy-subagent/SKILL.md`). It teaches Capy agents when to delegate, how to write the prompt, and how to verify agy's diff before trusting it.

## Requirements

- macOS or Linux with Node.js 20 or newer.
- The official agy CLI, installed (https://antigravity.google/docs/cli) and signed in once interactively (`agy` or `agy login`). Check with `agy login --status`.
- For the CLI and stdio server: a Capy thread whose workspace is on that same machine, i.e. a paired device in the Capy desktop app or `capy dock`. For remote mode: any Capy thread, plus one always-on Linux box you control.

> **Device threads and the plugin (tested December 2026, Capy desktop 0.13.1).** After the plugin is added, Settings shows the `agy` server as connected, but device threads expose none of its tools and do not load the plugin skill. The desktop app never spawned the server, which matches the Capy docs: plugin STDIO servers and skills run on cloud machines. On a device, use the **CLI**, and install the skill as a Drive or repo skill: copy `skills/agy-subagent/` into a Capy Drive `skills/` folder or into the repo's `.agents/skills/`. The MCP server stays useful for hosts that do spawn STDIO servers. Its launcher wraps `npx` in `/bin/sh` and adds Homebrew/nvm/Volta paths, because GUI apps on macOS start with a minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) in which plain `npx` fails.

## Remote mode (v0.2)

```mermaid
sequenceDiagram
  participant Capy as Capy thread (device or cloud)
  participant Caddy as Caddy (HTTPS, your domain)
  participant Srv as capy-agy-remote (127.0.0.1)
  participant GH as GitHub
  participant Agy as agy acp --sandbox
  Capy->>Caddy: POST /mcp, Authorization: Bearer
  Caddy->>Srv: reverse_proxy
  Capy->>Srv: agy_run {repo, base, patch?, prompt}
  Srv->>GH: fetch allowlisted repo (deploy key)
  Srv->>Srv: git worktree at base, git apply patch
  Srv->>Agy: session/new cwd=worktree, session/prompt
  Srv-->>Capy: task_id + progress (<= 50 s), then agy_wait ...
  Agy-->>Srv: end_turn
  Srv-->>Capy: summary + unified diff (agy's changes only)
  Capy->>Capy: git apply, review, run tests, commit
```

**Tools** (namespace `agy` in Capy):

| Tool | What it does |
| - | - |
| `agy_repos` | The allowlisted repositories, their default base and whether push is enabled. |
| `agy_run` | `repo` (owner/name), `base` (pushed branch or full sha, default `main`), optional `patch` (your uncommitted/unpushed work as `git diff --binary <base>`), `prompt`, `model`, `effort`, `mode`, `policy`, `timeout_minutes`, `wait_seconds` (≤ 50). Returns `task_id` and status `preparing`/`running`, `pending_requests`, or the final result. |
| `agy_wait` | Waits up to 50 s, then returns progress or the result. |
| `agy_decide` | Answers a pending permission request or question (one-time only). |
| `agy_follow_up` | Another prompt in the same agy session and worktree; the diff stays cumulative. |
| `agy_diff` | The whole diff in chunks (`offset`/`limit`) when the inline one is truncated (> 150k chars). |
| `agy_push` | Optional: commits base + patch + agy's changes as one commit and pushes a **new** `agy/…` branch (never force, never an existing name). Only for repos with `push: true`. |
| `agy_cancel`, `agy_close` | Cancel the turn; delete the task's worktree. |
| `agy_list`, `agy_models`, `agy_doctor` | Tasks on the server, models of the signed-in account, health (install, sign-in, ACP, limits). |

The final result has the usual fields (`summary`, `files_edited_by_agy`, `files_changed`, `actions`, `permissions`, `model.confirmed`, `usage`) plus `base_sha`, `files_in_diff`, `diff_stat`, `diff`, `diff_truncated`, `byproducts_excluded` (e.g. `__pycache__/`, `.pytest_cache/`, `node_modules/` are never put in the diff) and `how_to_apply`. Apply it in a checkout at `base_sha` (with the same uncommitted changes you sent as `patch`): `git apply --check d.patch && git apply d.patch`.

### Deploy on a Linux box

Requirements: 64-bit Linux with systemd, Node.js ≥ 20, git, and Caddy already serving ports 80/443 (or any reverse proxy with TLS; pass `--skip-caddy`). A DNS A/AAAA record for the subdomain must point at the box.

```bash
git clone https://github.com/alertemikope/capy-agy-subagent && cd capy-agy-subagent
sudo bash deploy/install.sh --ref v0.2.0 --domain agy.example.com --repo you/your-repo:push --repo you/other-repo
```

The installer is idempotent (re-run it to add `--repo` entries or upgrade with `--ref`). It:

1. checks the OS is 64-bit, Node ≥ 20 and git;
2. creates the system user `capy-agy` (home `/var/lib/capy-agy`) and installs agy for it with the official installer;
3. clones the server to `/opt/capy-agy-subagent` (owned by the admin who ran sudo, not writable by `capy-agy`);
4. writes `/etc/capy-agy/`: `config.json` (allowlist + limits), `bearer-token` (root-only, 600) and `bearer-token.sha256` (the only thing the server reads), one ed25519 **deploy key** per repo under `keys/`, and pins GitHub's host keys;
5. installs and starts `capy-agy.service` (hardened: `ProtectSystem=strict`, `ProtectHome=true`, `NoNewPrivileges`, `PrivateTmp`, writes only to `/var/lib/capy-agy`), listening on `127.0.0.1:8799`;
6. lets the admin restart the service without a password (`/etc/sudoers.d/capy-agy`, `systemctl start|stop|restart capy-agy.service` only);
7. backs up `/etc/caddy/Caddyfile`, appends a site block that proxies only `/mcp` and `/healthz`, runs `caddy validate` and **reloads** Caddy (restoring the backup if validation fails; other sites are untouched);
8. opens `agy` as `capy-agy` so you sign in with Google yourself (over SSH is fine).

Then add each deploy key (`/etc/capy-agy/keys/<owner>__<name>.pub`) to its repository, with write access only if you enabled push:

```bash
gh repo deploy-key add /etc/capy-agy/keys/you__your-repo.pub --repo you/your-repo --title capy-agy --allow-write
```

HTTPS tokens instead of deploy keys: put a fine-grained token (Contents read, plus write for push, only on the allowlisted repos) in a root:capy-agy 640 file, set `"github_token_file"` in the config and use `https://github.com/...` URLs.

**Config** (`/etc/capy-agy/config.json`, defaults shown): `host` 127.0.0.1, `port` 8799, `state_dir`, `token_sha256_file`, `repos` (`{"owner/name": {"url", "ssh_key", "push", "default_base"}}`), `max_concurrent` 2, `default_timeout_minutes` 30, `max_timeout_minutes` 90, `task_ttl_hours` 24, `max_tasks` 20, `max_patch_bytes` 5 MB, `max_inline_diff_chars` 150000, `push_branch_prefix` `agy/`, `commit_author`, `allow_no_sandbox` false.

### Connect Capy

1. In **your own terminal** (never paste it into a chat): `ssh -t your-box sudo cat /etc/capy-agy/bearer-token`.
2. Capy → **Settings → MCP & plugins → Add MCP server** → Streamable HTTP, URL `https://agy.example.com/mcp`, header `Authorization` = `Bearer <token>`, name `agy`.
3. A new thread lists `agy_run`, `agy_wait`, … Check with `agy_doctor`.

Smoke test without Capy: `CAPY_AGY_TOKEN_FILE=<file holding the token> node deploy/smoke.mjs https://agy.example.com/mcp [tool] [json-args]`.

Rotate the token: `sudo rm /etc/capy-agy/bearer-token && sudo bash deploy/install.sh` (the server picks up the new hash within 10 s), then update the header in Capy.

### Remote security model

- **Auth.** Every `/mcp` request needs `Authorization: Bearer <token>` (256-bit random). The server stores only its SHA-256 and compares in constant time, so neither the server process nor agy (same user) can read the token. 20 failed attempts per IP per minute → 429. Requests are logged as method + tool name + status, never headers or bodies. TLS terminates at Caddy; the server binds to 127.0.0.1 only.
- **Scope.** agy works only in throwaway worktrees of **allowlisted** repositories under `/var/lib/capy-agy/tasks/`, as the unprivileged `capy-agy` user, with `agy acp --sandbox` forced (no network in its terminal) unless `allow_no_sandbox` is set. `ProtectHome=true` hides every `/home`, and `ProtectSystem=strict` makes the rest of the system read-only. The same permission policy as the stdio server applies; escalations come back as `pending_requests`.
- **Git credentials.** Fetch and push run in the server, never inside agy. Deploy keys are per repository, and agy's environment has no git credential variables. They are still readable by the `capy-agy` user, so agy could read them through a tool call that bypasses the policy; scope them to the allowlisted repos and give write access only when you need `agy_push`. `agy_push` only creates new `agy/…` branches and never force-pushes.
- **Limits.** `max_concurrent` tasks preparing or running (default 2, personal quota guard), a per-turn timeout (default 30, max 90 minutes), patches ≤ 5 MB, at most 20 task worktrees; idle tasks are deleted after 24 h and failed ones right away.
- **Account.** agy is signed in by you, as `capy-agy`, on your own box. The server never reads `~/.gemini` or calls ACP `authenticate`. Anyone with the bearer token can spend your agy quota on the allowlisted repos, so treat it like a password.

## Install

### Capy plugin

Open `https://capy.ai/settings/mcp?github=https://github.com/alertemikope/capy-agy-subagent`, or go to **Settings → MCP & plugins → From GitHub repository** and paste the repository URL. Review it, then **Add plugin**.

The plugin's MCP server runs `npx -y github:alertemikope/capy-agy-subagent#v0.2.0` through a `/bin/sh` launcher that fixes `PATH`, and it adds the `agy-subagent` skill. On device threads, see the note under Requirements.

### CLI (works from any thread's bash on the machine where agy is signed in)

```bash
npm install -g github:alertemikope/capy-agy-subagent
capy-agy doctor
capy-agy run --cwd /path/to/repo "Fix the failing test in src/date.test.ts; run npm test to verify."
capy-agy run --cwd /path/to/repo --session <session_id from the previous result> "Also handle leap years."
capy-agy models
```

`capy-agy run` streams progress to stderr and prints JSON to stdout: `status`, `summary`, `files_changed` (this turn), `diff_stat_vs_head` (cumulative), `actions`, `session_id`, `turn`, `permissions`, `model.confirmed` and `usage`. Exit codes are 0 for completed, 1 for failed and 130 for cancelled; Ctrl-C sends ACP `session/cancel`. Run `capy-agy --help` for every flag.

### MCP server outside the plugin

```json
{ "mcpServers": { "agy": { "command": "npx", "args": ["-y", "github:alertemikope/capy-agy-subagent"] } } }
```

## How it works

```mermaid
sequenceDiagram
  participant Capy as Capy agent
  participant Bridge as capy-agy-subagent
  participant Agy as agy acp --sandbox (official binary)
  Capy->>Bridge: agy_run {prompt, cwd, model?}
  Bridge->>Agy: initialize, session/new, set_config_option, session/prompt
  Agy-->>Bridge: session/update (tool calls, diffs, messages)
  Agy->>Bridge: session/request_permission
  Bridge-->>Agy: allow_once / reject_once (policy) or escalate to the caller
  Bridge-->>Capy: run_id + progress (<= 55 s), then agy_wait ...
  Agy-->>Bridge: prompt result (end_turn)
  Bridge-->>Capy: summary, files_changed, diff_stat_vs_head, actions, permissions
```

- One `agy acp` process per server, reused across runs. Sessions are agy conversations, so a follow-up keeps agy's context. Follow-ups survive a server restart through ACP `session/resume`, falling back to `session/load`. Run metadata (never prompts or credentials) is kept in `~/.local/state/capy-agy-subagent/runs.json`.
- The model and thinking level are set with `session/set_config_option`. The result reports what was requested and what agy confirmed.
- **Headless fallback.** If `agy acp` cannot start, the bridge runs `agy -p --output-format json` with stdin closed. Its permissions are policy-only: agy soft-denies anything that needs approval. Force either backend with `backend: "acp" | "headless"`.
- Every first prompt gets a short preamble: stay in the workspace, do not commit/push/publish or touch credentials, end with a summary.

## Safety and permissions

agy asks before risky actions (`session/request_permission`). The bridge answers each request with **one-time** options only and never `allow_always`:

| Policy | Approves | Denies | Escalates to the caller |
| - | - | - | - |
| `workspace` (default) | reads and edits inside `cwd`/`add_dirs`; allowlisted build/test/lint/read-only git commands (every segment of a compound command must match) | paths outside the workspace; `.env`, keys and other sensitive files; git/gh mutations; sudo; keychain and credential stores; `curl \| sh`; publishing; environment dumps | other commands, network, unknown tool kinds, agy's questions |
| `read-only` | reads inside the workspace | everything else | agy's questions |
| `trusted` | also other workspace commands, network | the same deny list and out-of-workspace paths | agy's questions |

- **Escalations.** Over MCP they appear as `pending_requests`, answered with `agy_decide`; one left unanswered is denied after 120 s. The CLI fails closed, denying escalations unless you pass `--approve-asks`.
- **Sandbox.** `agy acp` runs with `--sandbox` by default, which keeps agy's terminal to the workspace and tmp with no network. Opt out per run with `sandbox: false` / `--no-sandbox`.
- **The policy is a guardrail, not an OS sandbox.** agy only asks about actions its own permission settings (`~/.gemini/antigravity-cli/settings.json`, Request Review preset) do not already allow. In practice that means edits and unusual commands. Reads and most sandboxed terminal commands run under agy's own rules without reaching the bridge, and the result's `actions` list marks them with "no permission request". The sandbox and the mandatory diff review cover the rest.
- **Concurrency.** At most 2 concurrent runs per server, set by `CAPY_AGY_MAX_CONCURRENT`, because heavy batching can hit personal quota rate limits. Each turn times out after 30 minutes by default.
- **Binary check.** On macOS the bridge refuses to run an `agy` binary that is not code-signed by Google (Apple Team ID `EQHXZ8M8AV`). `AGY_BIN` points it at a specific install, and `AGY_SKIP_SIGNATURE_CHECK=1` overrides the check at your own risk. `AGY_CLI_DISABLE_AUTO_UPDATE=true` is set for spawned processes.

## Terms of service and credentials

This project only **spawns your own, official `agy` binary** as a local subprocess, the way an editor's ACP integration does:

- It never reads, copies, logs, stores or proxies agy's OAuth tokens or other credentials: no access to `~/.gemini`, the Keychain, or agy's network traffic.
- It never calls ACP `authenticate`. Signing in is something you do yourself in a terminal.
- It exposes no model API or proxy endpoint. Every request is an agy session on your account and counts against your plan's quota.
- Error messages from agy are redacted for token-like strings before they are shown.

Google's forum guidance is that driving the signed-in official CLI headlessly is allowed as long as tools don't extract or intercept credentials. Heavy automated batching may still hit personal quota limits. You remain responsible for complying with the Antigravity / Google terms that apply to your account. Do not install and sign in agy on shared or cloud machines.

## Development

```bash
npm install
npm run typecheck && npm test   # policy + remote workspace unit tests
npm run build                   # bundles src/ into dist/ (committed, so GitHub installs need no build step)
CAPY_AGY_DEBUG=1 node bin/capy-agy.mjs run --cwd /tmp/scratch-repo "..."
```

## Credits

The design ideas come from these MIT-licensed projects; no code was copied:

- [Cynnamoroll/factory-external-acp](https://github.com/Cynnamoroll/factory-external-acp): delegating from one agent host to official CLIs over ACP, with run/wait/cancel, model checks, a permission filter and a git guard.
- [davdittrich/agy-subagent](https://github.com/davdittrich/agy-subagent): an MCP stdio server over one `agy acp --sandbox` with follow-ups and replay-free resume.

Built on the official [Agent Client Protocol TypeScript SDK](https://github.com/agentclientprotocol/typescript-sdk) (Apache-2.0) and the [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) (MIT), both bundled into `dist/`.

Not affiliated with Google or Capy. "Antigravity" is a trademark of Google LLC.

## License

MIT
