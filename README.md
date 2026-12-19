# capy-agy-subagent

Use Google's official **Antigravity CLI (`agy`)** as a coding subagent from [Capy](https://capy.ai) threads and Captains.

A Capy agent hands a self-contained coding task to the `agy` that is installed and signed in on your own machine. The plugin talks to agy over the [Agent Client Protocol](https://agentclientprotocol.com) (`agy acp --sandbox`), keeps agy inside one workspace directory, and returns:

- agy's summary,
- the files it changed in this turn and a cumulative `git diff --stat` against HEAD,
- every permission decision it made.

The Capy agent then reviews the diff, runs the tests and commits. agy never commits.

It ships three things:

- **MCP stdio server** (`agy`). Tools: `agy_run`, `agy_wait`, `agy_decide`, `agy_follow_up`, `agy_cancel`, `agy_list`, `agy_models`, `agy_doctor`. Every call returns within about 55 s, so a long agy turn never blocks a single tool call.
- **CLI** (`capy-agy`). It prints a JSON result for bash use, which suits background operations on long turns and machines where plugin MCP servers do not run.
- **Skill** (`skills/agy-subagent/SKILL.md`). It teaches Capy agents when to delegate, how to write the prompt, and how to verify agy's diff before trusting it.

## Requirements

- macOS or Linux with Node.js 20 or newer.
- The official agy CLI, installed (https://antigravity.google/docs/cli) and signed in once interactively (`agy` or `agy login`). Check with `agy login --status`.
- A Capy thread whose workspace is on that same machine, i.e. a paired device in the Capy desktop app or `capy dock`.

> **Device threads and the plugin (tested December 2026, Capy desktop 0.13.1).** After the plugin is added, Settings shows the `agy` server as connected, but device threads expose none of its tools and do not load the plugin skill. The desktop app never spawned the server, which matches the Capy docs: plugin STDIO servers and skills run on cloud machines. On a device, use the **CLI**, and install the skill as a Drive or repo skill: copy `skills/agy-subagent/` into a Capy Drive `skills/` folder or into the repo's `.agents/skills/`. The MCP server stays useful for hosts that do spawn STDIO servers. Its launcher wraps `npx` in `/bin/sh` and adds Homebrew/nvm/Volta paths, because GUI apps on macOS start with a minimal `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) in which plain `npx` fails.

## Install

### Capy plugin

Open `https://capy.ai/settings/mcp?github=https://github.com/alertemikope/capy-agy-subagent`, or go to **Settings → MCP & plugins → From GitHub repository** and paste the repository URL. Review it, then **Add plugin**.

The plugin's MCP server runs `npx -y github:alertemikope/capy-agy-subagent#v0.1.3` through a `/bin/sh` launcher that fixes `PATH`, and it adds the `agy-subagent` skill. On device threads, see the note under Requirements.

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
npm run typecheck && npm test   # policy unit tests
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
